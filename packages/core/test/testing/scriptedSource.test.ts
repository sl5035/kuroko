import { RpcError } from "@kuroko/protocol"
import { describe, expect, expectTypeOf, test } from "vitest"
import type { CheckResult, Connector, ItemRef, SourceEvent } from "../../src/connectors/contract"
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
import { CONNECTORS, createConnector, type ConnectorEntry, type ConnectorRegistry } from "../../src/connectors/registry"
import type { RateProfile } from "../../src/platform/http"
import {
  type CallStep,
  createTestPlatform,
  FakeClock,
  type FetchAnswer,
  type ListStep,
  type ScriptedBatch,
  type ScriptedCall,
  type ScriptedCheck,
  type ScriptedFailure,
  type ScriptedPause,
  ScriptedSource,
  type ScriptedSourceOptions,
  type ScriptedStream,
  type SyncStep,
  UnscriptedCallError
} from "../../src/testing/index"
import { at, HOUR, issue, NEVER, START } from "../ingest/support"

const TOKEN = "made-up-token"
const WINDOW = { end: at(60) }
const ISSUE_A = issue("a")
const ISSUE_B = issue("b", { createdAt: at(1) })
const ISSUE_C = issue("c", { createdAt: at(2) })

const REFUSED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
const UNDER_PERMITTED: CheckResult = {
  problem: "forbidden",
  identity: { ref: "linear:user:u-1", name: "Theo Brandt" },
  missing: ["read"],
  containers: [],
  expiresAt: at(600)
}

/** A connector that can be asked by id and for a listing, as every connector a scripted source builds can. */
type WholeConnector = Connector & Required<Pick<Connector, "fetch" | "listIds">>

/** An account of a scripted source, as a test holds it. */
interface Account<Built extends Connector = WholeConnector> {
  connector: Built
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
  /** The clock to build the connector on; one that starts on 2025-01-01, long before the events of the helpers, when omitted. */
  clock?: FakeClock
}

/** Builds a connector as the runtime does: through a registry that holds the entry in the fixture's place. */
function build(entry: ConnectorEntry<"fixture">, account: AccountOptions = {}): Account<Connector> {
  const { containers = [], since = null, options = {}, secrets = { token: TOKEN }, baseUrl } = account
  const { files, http, sockets, workers, clock, logger } = createTestPlatform({ clock: account.clock })
  const connector = createConnector({ ...CONNECTORS, fixture: entry }, "fixture", {
    config: { containers, since, options },
    files,
    http,
    sockets,
    workers,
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

/** Builds a connector of the source from the source's own entry: one that can be asked by id and for a listing. */
function connect(source: ScriptedSource, account: AccountOptions = {}): Account {
  const { connector, clock, secrets } = build(source.entry, account)
  if (!isWhole(connector)) throw new Error("the connector of a scripted source lacks fetch or listIds")
  return { connector, clock, secrets }
}

function isWhole(connector: Connector): connector is WholeConnector {
  return connector.fetch !== undefined && connector.listIds !== undefined
}

/** Names issues by their ids, as a listing names them and as a read by id is asked for them. */
function refs(...objectIds: string[]): ItemRef[] {
  return objectIds.map((objectId) => ({ objectId, kind: "issue" }))
}

/** A read as it is being made: what it yielded so far, and `ended`, which resolves to what cut the read short or to undefined. */
function reading<Page>(pages: AsyncIterable<Page>): { yielded: Page[]; ended: Promise<unknown> } {
  const yielded: Page[] = []
  const all = async (): Promise<void> => {
    for await (const page of pages) yielded.push(page)
  }
  return { yielded, ended: failureOf(all()) }
}

async function collect<Page>(pages: AsyncIterable<Page>): Promise<Page[]> {
  const collected: Page[] = []
  for await (const page of pages) collected.push(page)
  return collected
}

/** A call that answers in one piece, as it is being made: the call itself, and whether it has answered or failed yet. */
function calling<Answer>(call: Promise<Answer>): { call: Promise<Answer>; isOver(): boolean } {
  let over = false
  const end = (): void => {
    over = true
  }
  void call.then(end, end)
  return { call, isOver: () => over }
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
    const progress = { done: 3, total: 4 }
    source.stream("issues").yields([ISSUE_A], { events: [ISSUE_B], failures, resumeAt: at(30) }, { events: [ISSUE_C], progress })
    const { connector } = connect(source)

    const batches = await collect(connector.sync("issues", null, WINDOW, NEVER))

    // Compared strictly: a step that names no time to resume at, or no progress, comes without the member, not with an empty one.
    expect(batches).toStrictEqual([
      { events: [ISSUE_A], cursor: 1, failures: [] },
      { events: [ISSUE_B], cursor: 2, failures, resumeAt: at(30) },
      { events: [ISSUE_C], cursor: 3, failures: [], progress }
    ])
  })

  test("yields a batch as the test wrote it, whatever the window, the account's since and the source's own name say", async () => {
    const source = new ScriptedSource({ source: "github" })
    source.stream("issues").yields([ISSUE_A, ISSUE_B])
    const { connector } = connect(source, { since: at(90) })

    const batches = await collect(connector.sync("issues", null, { end: at(-60) }, NEVER))

    expect(batches).toEqual([{ events: [ISSUE_A, ISSUE_B], cursor: 1, failures: [] }])
    expect(batches[0]?.events[0]).toBe(ISSUE_A)
    expect(ISSUE_A).toMatchObject({ source: "linear", via: "poll", occurredAt: at(0) })
  })

  test("goes on after the steps a cursor counts, and yields nothing from a cursor at the last step or past it", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], [ISSUE_B], [ISSUE_C])
    const { connector } = connect(source)

    expect(await collect(connector.sync("issues", 2, WINDOW, NEVER))).toEqual([{ events: [ISSUE_C], cursor: 3, failures: [] }])
    expect(await collect(connector.sync("issues", 3, WINDOW, NEVER))).toEqual([])
    expect(await collect(connector.sync("issues", 99, WINDOW, NEVER))).toEqual([])
  })

  // Each cursor stands in a row of its own: a row is spread, so a bare [2] would be handed in as the count 2.
  test.each([["what"], ["2"], [-1], [1.5], [{ page: 1 }], [[2]]])(
    "reads from the first step for the cursor %j, which is no count of steps",
    async (cursor) => {
      const source = new ScriptedSource()
      source.stream("issues").yields([ISSUE_A], [ISSUE_B], [ISSUE_C])
      const { connector } = connect(source)

      const batches = await collect(connector.sync("issues", cursor, WINDOW, NEVER))

      expect(batches.map((batch) => batch.cursor)).toEqual([1, 2, 3])
      expect(batches.flatMap((batch) => batch.events)).toEqual([ISSUE_A, ISSUE_B, ISSUE_C])
    }
  )

  test("yields a step added after an earlier read ended, to a read that goes on from that read's cursor", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], [ISSUE_B])
    const { connector } = connect(source)

    const first = await collect(connector.sync("issues", null, WINDOW, NEVER))
    source.stream("issues").yields([ISSUE_C])
    const second = await collect(connector.sync("issues", first.at(-1)?.cursor ?? null, WINDOW, NEVER))

    expect(first.map((batch) => batch.cursor)).toEqual([1, 2])
    expect(second).toEqual([{ events: [ISSUE_C], cursor: 3, failures: [] }])
  })

  test("yields a step added while a read is under way, to that very read", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], { pauseMs: 1_000 })
    const { connector, clock } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    source.stream("issues").yields([ISSUE_B])
    clock.advance(1_000)

    expect(await read.ended).toBeUndefined()
    expect(read.yielded).toEqual([
      { events: [ISSUE_A], cursor: 1, failures: [] },
      { events: [ISSUE_B], cursor: 3, failures: [] }
    ])
  })

  test("throws a failure once, in mid-stream, and passes over it afterwards", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(START + 90_000)
    source.stream("issues").yields([ISSUE_A], { fail: limited }, [ISSUE_B])
    const { connector } = connect(source)

    const first = reading(connector.sync("issues", null, WINDOW, NEVER))

    expect(await first.ended).toBe(limited)
    expect(first.yielded).toEqual([{ events: [ISSUE_A], cursor: 1, failures: [] }])
    // The batch after a failure that was passed over keeps the cursor of its own place.
    expect(await collect(connector.sync("issues", 1, WINDOW, NEVER))).toEqual([{ events: [ISSUE_B], cursor: 3, failures: [] }])
  })

  test("throws a failure with times: 2 for two reads and lets the third pass, and one with times: Infinity for every read", async () => {
    const source = new ScriptedSource()
    const down = new UnavailableError()
    const gone = new StreamGoneError()
    source.stream("issues").yields({ fail: down, times: 2 }, [ISSUE_A])
    source.stream("comments").yields({ fail: gone, times: Infinity }, [ISSUE_B])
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
    source.stream("issues").yields({ fail: limited }, [ISSUE_A])
    const [first, second] = [connect(source).connector, connect(source).connector]

    expect(await failureOf(collect(first.sync("issues", null, WINDOW, NEVER)))).toBe(limited)
    // What two accounts that chose the same stream see: the failure went to whichever read first.
    expect(await collect(second.sync("issues", null, WINDOW, NEVER))).toEqual([{ events: [ISSUE_A], cursor: 2, failures: [] }])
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
    source.stream("issues").yields([ISSUE_A], { fail: error })
    const { connector } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))

    expect(await read.ended).toBe(error)
    expect(error).toMatchObject(kept)
    expect(read.yielded).toHaveLength(1)
  })

  test("holds a read at a pause until the test has moved the connector's clock past it, and not a millisecond sooner", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields({ pauseMs: 2_500 }, [ISSUE_A])
    const { connector, clock } = connect(source)

    const read = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const duringThePause = read.yielded.length
    clock.advance(1)

    expect(await read.ended).toBeUndefined()
    expect(duringThePause).toBe(0)
    expect(read.yielded).toEqual([{ events: [ISSUE_A], cursor: 2, failures: [] }])
  })

  test("waits a pause again at every read that reaches it", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields({ pauseMs: 2_500 }, [ISSUE_A])
    const { connector, clock } = connect(source)
    const first = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_500)
    await first.ended

    const second = reading(connector.sync("issues", null, WINDOW, NEVER))
    await clock.turn()
    clock.advance(2_499)
    await clock.turn()
    const duringThePause = second.yielded.length
    clock.advance(1)

    expect(await second.ended).toBeUndefined()
    expect([first.yielded.length, duringThePause, second.yielded.length]).toEqual([1, 0, 1])
  })

  test("ends a read that is called off with the signal's own reason, inside a pause and before its first step", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], { pauseMs: 2_500 }, [ISSUE_B])
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was paused")

    const underWay = reading(connector.sync("issues", null, WINDOW, caller.signal))
    await clock.turn()
    caller.abort(reason)
    const calledOffBefore = reading(connector.sync("issues", null, WINDOW, AbortSignal.abort(reason)))

    expect(await underWay.ended).toBe(reason)
    expect(underWay.yielded).toEqual([{ events: [ISSUE_A], cursor: 1, failures: [] }])
    expect(await calledOffBefore.ended).toBe(reason)
    expect(calledOffBefore.yielded).toEqual([])
  })

  test("looks at its signal before each step: a read that is called off between two batches yields no other", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], [ISSUE_B])
    const { connector } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was removed")

    const batches = connector.sync("issues", null, WINDOW, caller.signal)[Symbol.asyncIterator]()
    const first = await batches.next()
    caller.abort(reason)

    await expect(batches.next()).rejects.toBe(reason)
    expect(first).toEqual({ done: false, value: { events: [ISSUE_A], cursor: 1, failures: [] } })
  })

  test("ends a read that was called off before it began with the signal's own reason, though no step is left for it to play", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A])
    source.stream("comments")
    const { connector } = connect(source)
    const reason = new Error("the account was removed")
    const calledOff = AbortSignal.abort(reason)

    // From a cursor at the last step, from one past it, and of a stream that was told of no step.
    expect(await failureOf(collect(connector.sync("issues", 1, WINDOW, calledOff)))).toBe(reason)
    expect(await failureOf(collect(connector.sync("issues", 99, WINDOW, calledOff)))).toBe(reason)
    expect(await failureOf(collect(connector.sync("comments", null, WINDOW, calledOff)))).toBe(reason)
  })

  test("ends a read that is called off only after its last step as a whole read: it has nothing more to ask its source", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A])
    const { connector } = connect(source)
    const caller = new AbortController()

    const batches = connector.sync("issues", null, WINDOW, caller.signal)[Symbol.asyncIterator]()
    const only = await batches.next()
    caller.abort(new Error("the account was removed"))

    expect(await batches.next()).toEqual({ done: true, value: undefined })
    expect(only).toEqual({ done: false, value: { events: [ISSUE_A], cursor: 1, failures: [] } })
  })

  test("rejects the read of a stream nobody scripted when it is first read, from whichever cursor", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A])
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
    source.stream("issues").yields([ISSUE_A])

    expect(await collect(called)).toEqual([{ events: [ISSUE_A], cursor: 1, failures: [] }])
  })
})

describe("ScriptedSource, a listing", () => {
  test("lists the pages the stream was told to, each with the place after it as its cursor, and goes on after a cursor", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").lists(refs("a", "b"), { fail: limited }, refs("c"))
    const { connector } = connect(source)

    const first = reading(connector.listIds("issues", null, NEVER))

    expect(await first.ended).toBe(limited)
    expect(first.yielded).toStrictEqual([{ ids: refs("a", "b"), cursor: 1 }])
    // As in a sync, the page after a failure that was passed over keeps the cursor of its own place.
    expect(await collect(connector.listIds("issues", 1, NEVER))).toStrictEqual([{ ids: refs("c"), cursor: 3 }])
  })

  test("lists nothing for a stream that was told of no listing, whatever its sync yields", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], [ISSUE_B])
    const { connector } = connect(source)

    expect(await collect(connector.listIds("issues", null, NEVER))).toEqual([])
  })

  test("replaces what was listed before when the stream is told again: the source holds other objects now", async () => {
    const source = new ScriptedSource()
    const issues = source.stream("issues").lists(refs("a"), refs("b"))
    const { connector } = connect(source)
    const before = await collect(connector.listIds("issues", null, NEVER))

    issues.lists(refs("z"))
    const after = await collect(connector.listIds("issues", null, NEVER))
    issues.lists(refs("z"), refs("y"), refs("x"))

    expect(before.map((page) => page.ids)).toEqual([refs("a"), refs("b")])
    expect(after).toEqual([{ ids: refs("z"), cursor: 1 }])
    // A cursor kept from before counts into the list as it now stands.
    expect(await collect(connector.listIds("issues", before.at(-1)?.cursor ?? null, NEVER))).toEqual([{ ids: refs("x"), cursor: 3 }])
  })

  test("goes on, in a listing that is under way, at its own place in the list as it then stands", async () => {
    const source = new ScriptedSource()
    const issues = source.stream("issues").lists(refs("a"), { pauseMs: 1_000 }, refs("b"))
    const { connector, clock } = connect(source)

    const listing = reading(connector.listIds("issues", null, NEVER))
    await clock.turn()
    issues.lists(refs("z"), refs("y"), refs("x"))
    clock.advance(1_000)

    expect(await listing.ended).toBeUndefined()
    expect(listing.yielded).toEqual([
      { ids: refs("a"), cursor: 1 },
      { ids: refs("x"), cursor: 3 }
    ])
    const again = await collect(connector.listIds("issues", null, NEVER))
    expect(again.map((page) => page.ids)).toEqual([refs("z"), refs("y"), refs("x")])
  })

  test("ends a listing that is called off with the signal's own reason, as it ends a sync", async () => {
    const source = new ScriptedSource()
    source.stream("issues").lists(refs("a"), { pauseMs: 1_000 }, refs("b"))
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was removed")

    const listing = reading(connector.listIds("issues", null, caller.signal))
    await clock.turn()
    caller.abort(reason)

    expect(await listing.ended).toBe(reason)
    expect(listing.yielded).toEqual([{ ids: refs("a"), cursor: 1 }])
  })

  test("ends a listing that was called off before it began with the signal's own reason, though no page is left to list", async () => {
    const source = new ScriptedSource()
    source.stream("issues").lists(refs("a"))
    source.stream("comments")
    const { connector } = connect(source)
    const reason = new Error("the account was removed")
    const calledOff = AbortSignal.abort(reason)

    // From a cursor at the last page, and of a stream that was told of no listing.
    expect(await failureOf(collect(connector.listIds("issues", 1, calledOff)))).toBe(reason)
    expect(await failureOf(collect(connector.listIds("comments", null, calledOff)))).toBe(reason)
  })

  test("spends the failure of a listing for the source, whichever of its connectors met it", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").lists({ fail: limited }, refs("a"))
    const [first, second] = [connect(source).connector, connect(source).connector]

    expect(await failureOf(collect(first.listIds("issues", null, NEVER)))).toBe(limited)
    expect(await collect(second.listIds("issues", null, NEVER))).toEqual([{ ids: refs("a"), cursor: 2 }])
  })

  test("lists a stream that was scripted only after the call, as the script stands when the listing begins", async () => {
    const source = new ScriptedSource()
    const { connector } = connect(source)

    const called = connector.listIds("issues", null, NEVER)
    source.stream("issues").lists(refs("a"))

    expect(await collect(called)).toEqual([{ ids: refs("a"), cursor: 1 }])
  })
})

describe("ScriptedSource, a read by id", () => {
  test("answers each item as the stream was told to: with its event, with how it is gone, or with why it cannot be read", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const other = issue("e")
    const issues = source.stream("issues").answers("a", ISSUE_A).answers("b", "deleted").answers("c", "hidden")
    issues.answers("d", { failure: "invalid_item" }).answers("e", other).answers("f", { failure: "too_large" })
    const { connector } = connect(source, { clock: new FakeClock(START + HOUR) })
    // Two for each list of a reading, asked in an order that is neither the ids' nor the one they were told in: each list keeps that order.
    const items: ItemRef[] = [{ objectId: "c", kind: "comment" }, ...refs("e", "f", "a"), { objectId: "d", kind: "document" }, ...refs("b")]

    const read = await connector.fetch("issues", items, NEVER)

    // An answer names no kind: what is gone or cannot be read is of the kind its item was asked for as.
    expect(read).toStrictEqual({
      events: [other, ISSUE_A],
      gone: [
        { objectId: "c", kind: "comment", how: "hidden" },
        { objectId: "b", kind: "issue", how: "deleted" }
      ],
      failures: [
        { source: "linear", kind: "issue", objectId: "f", reason: "too_large" },
        { source: "linear", kind: "document", objectId: "d", reason: "invalid_item" }
      ],
      at: at(60)
    })
    expect(read.events[1]).toBe(ISSUE_A)
  })

  test("answers an item as the stream was last told to, and a read that asks for nothing with nothing", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").answers("a", "hidden")
    const { connector } = connect(source)

    const hidden = await connector.fetch("issues", refs("a"), NEVER)
    issues.answers("a", ISSUE_A)

    expect(hidden.gone).toEqual([{ objectId: "a", kind: "issue", how: "hidden" }])
    expect(await connector.fetch("issues", refs("a"), NEVER)).toMatchObject({ events: [ISSUE_A], gone: [] })
    expect(await connector.fetch("issues", [], NEVER)).toEqual({ events: [], gone: [], failures: [], at: "2025-01-01T00:00:00.000Z" })
  })

  test("times a reading by the connector's clock, by its newest event where that is later, or as the stream was told to", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").answers("a", "deleted")
    const { connector, clock } = connect(source)
    const timeOf = async (...objectIds: string[]): Promise<string> => (await connector.fetch("issues", refs(...objectIds), NEVER)).at
    const told = "2025-01-01T00:00:10.000Z"

    const atTheStart = await timeOf("a")
    clock.advance(90_250)
    const later = await timeOf("a")
    issues.answers("b", ISSUE_B).answers("c", ISSUE_C).answers("d", { failure: "invalid_item" })
    const byItsNewestEvent = [await timeOf("a", "c", "b"), await timeOf("b", "c")]
    issues.readingAt = told
    const asTold = [await timeOf("a"), await timeOf("b", "c"), await timeOf("c", "a", "d"), await timeOf("d"), await timeOf()]

    expect([atTheStart, later]).toEqual(["2025-01-01T00:00:00.000Z", "2025-01-01T00:01:30.250Z"])
    expect(byItsNewestEvent).toEqual([ISSUE_C.occurredAt, ISSUE_C.occurredAt])
    // A time the stream was told is taken as it is, be it before the clock's and before the reading's events, and whatever the
    // reading holds: a removal, events alone, an event beside a removal and a failure, a failure alone, nothing.
    expect(asTold).toEqual([told, told, told, told, told])
  })

  test("refuses to time a removal before the newest event the stream's sync is scripted to yield for the object", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").yields([ISSUE_A], [ISSUE_B], [issue("d")])
    issues.answers("a", "deleted").answers("b", "hidden").answers("c", ISSUE_C).answers("d", { failure: "invalid_item" })
    // e's event is of the start, a minute before b's newest version. z is gone as well, and no step of the sync yields it.
    issues.answers("e", issue("e")).answers("z", "hidden")
    const { connector } = connect(source)
    const failureOfReading = (...objectIds: string[]): Promise<unknown> => failureOf(connector.fetch("issues", refs(...objectIds), NEVER))
    const tooEarly = (place: number): string =>
      `item ${place} of a fetch is gone before its newest scripted event: start the clock at or after the events, or set readingAt`

    const [deleted, second, hidden] = [await failureOfReading("a"), await failureOfReading("d", "a"), await failureOfReading("b")]
    const besideAnEvent = await failureOfReading("e", "b")
    const besideARemoval = [await failureOfReading("z", "a"), await failureOfReading("a", "z")]

    for (const refusal of [deleted, second, hidden]) expect(refusal).toBeInstanceOf(UnscriptedCallError)
    // Named by its place among the items asked for, never by its id. Only what is gone is refused: d, which is yielded too, is not.
    expect([deleted, second, hidden]).toMatchObject([{ message: tooEarly(1) }, { message: tooEarly(2) }, { message: tooEarly(1) }])
    // An event that times its reading too early for the removal beside it saves nothing, and every removal of a reading is judged.
    expect(besideAnEvent).toMatchObject({ message: tooEarly(2) })
    expect(besideARemoval).toMatchObject([{ message: tooEarly(2) }, { message: tooEarly(1) }])
    // A reading that one of its own events times late enough is taken: the removal is stored after the object's newest version.
    expect(await connector.fetch("issues", refs("c", "a"), NEVER)).toMatchObject({
      gone: [{ objectId: "a", how: "deleted" }],
      at: ISSUE_C.occurredAt
    })
  })

  // In both, b's newest version is of START + 300,000 ms, and a later event of another object is beside it.
  test.each<[string, SyncStep[]]>([
    [
      "in a batch written as its events alone, before an older version",
      [[issue("b", { createdAt: at(5) }), issue("c", { createdAt: at(9) })], { pauseMs: 1_000 }, [ISSUE_B]]
    ],
    [
      "in a batch written whole, after an older version",
      [[ISSUE_B], { fail: new UnavailableError() }, { events: [issue("c", { createdAt: at(9) }), issue("b", { createdAt: at(5) })] }]
    ]
  ])("takes a removal at the time of the object's newest scripted event and not 1 ms before: %s", async (_name, steps) => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").yields(...steps)
    issues.answers("b", "deleted")
    const { connector, clock } = connect(source, { clock: new FakeClock(START + 299_999) })

    const tooEarly = await failureOf(connector.fetch("issues", refs("b"), NEVER))
    clock.advance(1)

    expect(tooEarly).toBeInstanceOf(UnscriptedCallError)
    expect(await connector.fetch("issues", refs("b"), NEVER)).toEqual({
      events: [],
      gone: [{ objectId: "b", kind: "issue", how: "deleted" }],
      failures: [],
      at: "2026-10-10T09:05:00.000Z"
    })
  })

  test("answers a removal whatever the clock says once the stream was told the time of its readings", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").yields([ISSUE_A]).answers("a", "deleted").answers("z", "hidden")
    const { connector } = connect(source)

    // No step of the sync yields z, so nothing can say that its removal comes too early.
    const neverYielded = await connector.fetch("issues", refs("z"), NEVER)
    issues.readingAt = "2025-06-01T00:00:00.000Z"
    const told = await connector.fetch("issues", refs("a"), NEVER)

    expect(neverYielded).toMatchObject({ gone: [{ objectId: "z", kind: "issue", how: "hidden" }], at: "2025-01-01T00:00:00.000Z" })
    expect(told).toEqual({
      events: [],
      gone: [{ objectId: "a", kind: "issue", how: "deleted" }],
      failures: [],
      at: "2025-06-01T00:00:00.000Z"
    })
  })

  test("fails a read by id as a whole with the very error, as often as the failure says, and answers the next", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const limited = new RateLimitedError(null)
    const down = new UnavailableError()
    const issues = source.stream("issues").answers("a", ISSUE_A).fetches({ fail: limited })
    const { connector } = connect(source)
    const failureOfReading = (): Promise<unknown> => failureOf(connector.fetch("issues", refs("a"), NEVER))

    expect(await failureOfReading()).toBe(limited)
    expect(await connector.fetch("issues", refs("a"), NEVER)).toMatchObject({ events: [ISSUE_A], failures: [] })
    issues.fetches({ fail: down, times: 2 })
    expect(await failureOfReading()).toBe(down)
    expect(await failureOfReading()).toBe(down)
    expect(await failureOfReading()).toBeUndefined()
    expect(source.calls.map((call) => call.method)).toEqual(["fetch", "fetch", "fetch", "fetch", "fetch"])
  })

  test("spends the failure of a read by id for the source, whichever of its connectors met it", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const limited = new RateLimitedError(null)
    source.stream("issues").answers("a", ISSUE_A).fetches({ fail: limited })
    const [first, second] = [connect(source).connector, connect(source).connector]

    expect(await failureOf(first.fetch("issues", refs("a"), NEVER))).toBe(limited)
    expect(await second.fetch("issues", refs("a"), NEVER)).toMatchObject({ events: [ISSUE_A] })
  })

  test("holds a read by id at a wait until the test has moved the connector's clock past it, and not a millisecond sooner", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues").answers("a", "deleted").fetches({ pauseMs: 5_000 })
    const { connector, clock } = connect(source)

    const read = calling(connector.fetch("issues", refs("a"), NEVER))
    await clock.turn()
    clock.advance(4_999)
    await clock.turn()
    const duringTheWait = read.isOver()
    clock.advance(1)

    // The reading is of the moment the source answered, not of the moment it was asked.
    expect(await read.call).toMatchObject({ gone: [{ objectId: "a" }], at: "2025-01-01T00:00:05.000Z" })
    expect(duringTheWait).toBe(false)
  })

  test("goes on, in a read by id that is under way, in the steps as they then stand", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const down = new UnavailableError()
    const issues = source.stream("issues").answers("a", ISSUE_A).fetches({ pauseMs: 5_000 })
    const { connector, clock } = connect(source)

    const underWay = failureOf(connector.fetch("issues", refs("a"), NEVER))
    await clock.turn()
    issues.fetches({ pauseMs: 5_000 }, { fail: down })
    clock.advance(5_000)

    expect(await underWay).toBe(down)
  })

  test("answers a read by id that is under way as the stream stands when it answers, not as it stood when it was asked", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").answers("a", "hidden").fetches({ pauseMs: 5_000 })
    const { connector, clock } = connect(source)

    const underWay = calling(connector.fetch("issues", refs("a"), NEVER))
    await clock.turn()
    issues.answers("a", ISSUE_A)
    issues.readingAt = "2025-06-01T00:00:00.000Z"
    clock.advance(5_000)

    expect(await underWay.call).toEqual({ events: [ISSUE_A], gone: [], failures: [], at: "2025-06-01T00:00:00.000Z" })
  })

  test("ends a read by id that is called off with the signal's own reason, inside its wait and with no step to play", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const issues = source.stream("issues").answers("a", ISSUE_A).fetches({ pauseMs: 5_000 })
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was paused")

    const underWay = failureOf(connector.fetch("issues", refs("a"), caller.signal))
    await clock.turn()
    caller.abort(reason)
    const insideItsWait = await underWay
    issues.fetches()

    expect(insideItsWait).toBe(reason)
    // The signal is looked at once more before the answer, so a read that was called off never answers.
    await expect(connector.fetch("issues", refs("a"), AbortSignal.abort(reason))).rejects.toBe(reason)
  })

  test("never answers a read by id that is called off once its last wait is over: it looks at its signal once more first", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues").answers("a", ISSUE_A).fetches({ pauseMs: 5_000 })
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was paused")

    const underWay = failureOf(connector.fetch("issues", refs("a"), caller.signal))
    await clock.turn()
    clock.advance(5_000)
    // The wait has ended and the read has not gone on yet: only a look at the signal after the last step can end it now.
    caller.abort(reason)

    expect(await underWay).toBe(reason)
  })

  test("looks at its signal before each step of a read by id: one that was called off before spends no failure", async () => {
    const source = new ScriptedSource({ source: "linear" })
    const limited = new RateLimitedError(null)
    source.stream("issues").answers("a", ISSUE_A).fetches({ fail: limited })
    const { connector } = connect(source)
    const reason = new Error("the account was removed")

    await expect(connector.fetch("issues", refs("a"), AbortSignal.abort(reason))).rejects.toBe(reason)
    await expect(connector.fetch("issues", refs("a"), NEVER)).rejects.toBe(limited)
  })

  test("rejects a read by id that asks for an item no answer is scripted for, by the item's place and never by its id", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues").answers("a", ISSUE_A)
    const { connector } = connect(source)

    const failure = await failureOf(connector.fetch("issues", refs("a", "quoll-71"), NEVER))
    const askedFirst = await failureOf(connector.fetch("issues", refs("quoll-71", "a"), NEVER))

    expect(failure).toBeInstanceOf(UnscriptedCallError)
    expect(failure).toMatchObject({ name: "UnscriptedCallError", message: "no answer is scripted for item 2 of a fetch" })
    // The place is the item's own among those asked for: not where its id sorts, and not behind the items that have an answer.
    expect(askedFirst).toMatchObject({ message: "no answer is scripted for item 1 of a fetch" })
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

  test("holds a check at a wait until the test has moved the connector's clock past it, and not a millisecond sooner", async () => {
    const source = new ScriptedSource().checking({ pauseMs: 3_000 })
    const { connector, clock } = connect(source)

    const check = calling(connector.check(NEVER))
    await clock.turn()
    clock.advance(2_999)
    await clock.turn()
    const duringTheWait = check.isOver()
    clock.advance(1)

    expect(await check.call).toMatchObject({ problem: null, identity: { name: "Scripted Person" } })
    expect(duringTheWait).toBe(false)
  })

  test("ends a check that is called off inside its wait with the signal's own reason", async () => {
    const source = new ScriptedSource().checking({ pauseMs: 3_000 })
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was removed")

    const underWay = failureOf(connector.check(caller.signal))
    await clock.turn()
    caller.abort(reason)

    expect(await underWay).toBe(reason)
  })

  test("never answers a check that is called off once its last wait is over: it looks at its signal once more first", async () => {
    const source = new ScriptedSource().checking({ pauseMs: 3_000 })
    const { connector, clock } = connect(source)
    const caller = new AbortController()
    const reason = new Error("the account was removed")

    const underWay = failureOf(connector.check(caller.signal))
    await clock.turn()
    clock.advance(3_000)
    // The wait has ended and the check has not gone on yet: only a look at the signal after the last step can end it now.
    caller.abort(reason)

    expect(await underWay).toBe(reason)
  })

  test("fails a check once with the very error a step holds, and answers the next", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checking({ fail: down })
    const { connector } = connect(source)

    await expect(connector.check(NEVER)).rejects.toBe(down)
    expect(await connector.check(NEVER)).toMatchObject({ problem: null })
  })

  test("spends the failure of a check for the source, whichever of its connectors met it", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checking({ fail: down })
    const [first, second] = [connect(source).connector, connect(source).connector]

    await expect(first.check(NEVER)).rejects.toBe(down)
    expect(await second.check(NEVER)).toMatchObject({ problem: null })
  })

  test("plays its steps at every call: a check told to wait and then to fail for good does both each time", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checking({ pauseMs: 1_000 }, { fail: down, times: Infinity })
    const { connector, clock } = connect(source)

    for (let call = 1; call <= 3; call++) {
      const check = calling(failureOf(connector.check(NEVER)))
      await clock.turn()
      clock.advance(999)
      await clock.turn()
      const duringTheWait = check.isOver()
      clock.advance(1)

      expect(await check.call).toBe(down)
      expect(duringTheWait).toBe(false)
    }
  })

  test("still rejects at every call with the error it was told to answer with, once its steps are taken away", async () => {
    const down = new UnavailableError()
    // Two steps to take away: either one, left behind, would fail a check with an error of its own.
    const source = new ScriptedSource().checking({ fail: new RateLimitedError(null) }, { fail: new AuthFailedError(), times: Infinity })
    const { connector } = connect(source)

    source.checking().checks(down)

    await expect(connector.check(NEVER)).rejects.toBe(down)
    await expect(connector.check(NEVER)).rejects.toBe(down)
  })

  test("goes on, in a check that is under way, in the steps as they then stand", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checking({ pauseMs: 3_000 })
    const { connector, clock } = connect(source)

    const underWay = failureOf(connector.check(NEVER))
    await clock.turn()
    source.checking({ pauseMs: 3_000 }, { fail: down })
    clock.advance(3_000)

    expect(await underWay).toBe(down)
  })

  test("answers a check that is under way with what it was told while it waited, not with what it had been told before", async () => {
    const down = new UnavailableError()
    const source = new ScriptedSource().checks(REFUSED).checking({ pauseMs: 3_000 })
    const { connector, clock } = connect(source)

    const underWay = failureOf(connector.check(NEVER))
    await clock.turn()
    source.checks(down)
    clock.advance(3_000)

    expect(await underWay).toBe(down)
  })
})

describe("ScriptedSource", () => {
  test("keeps one script for each stream, made when the stream is first asked for", () => {
    const source = new ScriptedSource()

    const issues = source.stream("issues").yields([ISSUE_A]).yields({ pauseMs: 400 }, [ISSUE_B])

    expect(source.stream("issues")).toBe(issues)
    expect(issues.syncSteps).toEqual([[ISSUE_A], { pauseMs: 400 }, [ISSUE_B]])
    expect(source.stream("comments").syncSteps).toEqual([])
  })

  test("keeps what a stream was told of its listing and of its reads by id, and replaces steps inside the list they are kept in", () => {
    const limited = new RateLimitedError(null)
    const issues = new ScriptedSource().stream("issues")
    const { listSteps, fetchSteps } = issues

    issues.lists(refs("a")).fetches({ pauseMs: 400 }, { fail: limited })
    issues.lists(refs("b"), { pauseMs: 400 }).fetches({ fail: limited }).answers("a", ISSUE_A).answers("b", "deleted")

    expect([issues.listSteps, issues.fetchSteps]).toEqual([[refs("b"), { pauseMs: 400 }], [{ fail: limited }]])
    expect(issues.listSteps).toBe(listSteps)
    expect(issues.fetchSteps).toBe(fetchSteps)
    expect([...issues.fetchAnswers]).toEqual([
      ["a", ISSUE_A],
      ["b", "deleted"]
    ])
    expect(issues.readingAt).toBeNull()
  })

  test("asks for the account's secret before every read, and passes on what that rejects with", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A])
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
    expect(await collect(connector.sync("issues", null, WINDOW, NEVER))).toEqual([{ events: [ISSUE_A], cursor: 1, failures: [] }])
    expect(await connector.check(NEVER)).toMatchObject({ problem: null })
  })

  test("asks for the secret before it looks at its script or at its signal: a read without one spends no failure", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").yields({ fail: limited }, [ISSUE_A])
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

  test("asks for the secret before a listing, a read by id or a check meets a step: one without it spends no failure", async () => {
    const source = new ScriptedSource()
    const [limited, down, refused] = [new RateLimitedError(null), new UnavailableError(), new AuthFailedError()]
    source.stream("issues").lists({ fail: limited }).fetches({ fail: down })
    source.checking({ fail: refused })
    const { connector, secrets } = connect(source, { secrets: {} })
    const calledOff = AbortSignal.abort(new Error("the account was paused"))

    const failures = [
      await failureOf(collect(connector.listIds("issues", null, calledOff))),
      await failureOf(collect(connector.listIds("comments", null, NEVER))),
      await failureOf(connector.fetch("issues", [], calledOff)),
      await failureOf(connector.fetch("comments", [], NEVER)),
      await failureOf(connector.check(calledOff))
    ]
    secrets.token = TOKEN

    expect(failures.map((failure) => failure instanceof SecretNotHeldError)).toEqual([true, true, true, true, true])
    expect(await failureOf(collect(connector.listIds("issues", null, NEVER)))).toBe(limited)
    expect(await failureOf(connector.fetch("issues", [], NEVER))).toBe(down)
    expect(await failureOf(connector.check(NEVER))).toBe(refused)
  })

  test("asks for the secret before a read by id and a listing too, and keeps both calls as they were made", async () => {
    const source = new ScriptedSource({ source: "linear" })
    source.stream("issues").lists(refs("a")).answers("a", ISSUE_A)
    const { connector, secrets } = connect(source, { secrets: {} })
    const [asked, listed] = [new AbortController().signal, new AbortController().signal]
    const items = refs("a")

    const read = await failureOf(connector.fetch("issues", items, asked))
    const listing = await failureOf(collect(connector.listIds("issues", 1, listed)))
    secrets.token = TOKEN

    expect(read).toBeInstanceOf(SecretNotHeldError)
    expect(listing).toMatchObject({ code: "secret_not_held", slot: "token" })
    expect(source.calls).toEqual([
      { method: "fetch", stream: "issues", items, signal: asked },
      { method: "listIds", stream: "issues", cursor: 1, signal: listed }
    ])
    const signals = source.calls.map((call) => (call.method === "streams" ? undefined : call.signal))
    expect(signals[0]).toBe(asked)
    expect(signals[1]).toBe(listed)
    expect(await connector.fetch("issues", items, NEVER)).toMatchObject({ events: [ISSUE_A] })
    expect(await collect(connector.listIds("issues", null, NEVER))).toEqual([{ ids: refs("a"), cursor: 1 }])
  })

  test("rejects a listing and a read by id of a stream nobody scripted, the listing when first read, whatever its cursor", async () => {
    const source = new ScriptedSource()
    source.stream("issues").lists(refs("a")).answers("a", ISSUE_A)
    const { connector } = connect(source)

    const called = connector.listIds("comments", 1, NEVER)
    const failures = [await failureOf(collect(called)), await failureOf(connector.fetch("comments", refs("a"), NEVER))]

    for (const failure of failures) {
      expect(failure).toBeInstanceOf(UnscriptedCallError)
      expect(failure).toMatchObject({ name: "UnscriptedCallError", message: "no stream of that name is scripted" })
    }
  })

  test("offers a connector the scripted streams its account chose, in the script's order", async () => {
    const source = new ScriptedSource()
    source.stream("issues")
    source.stream("comments")
    // Asked for once more: a stream keeps the place it had when it was first asked for.
    source.stream("issues")

    expect(await connect(source, { containers: ["issues", "gone"] }).connector.streams()).toEqual(["issues"])
    expect(await connect(source, { containers: ["comments", "issues"] }).connector.streams()).toEqual(["issues", "comments"])
    expect(await connect(source, { containers: [] }).connector.streams()).toEqual([])
  })

  test("offers a stream that was scripted only after the connector was built, in a check and among its account's streams", async () => {
    const source = new ScriptedSource()
    source.stream("issues")
    const { connector } = connect(source, { containers: ["issues", "comments"] })

    source.stream("comments")

    expect((await connector.check(NEVER)).containers.map((container) => container.id)).toEqual(["issues", "comments"])
    expect(await connector.streams()).toEqual(["issues", "comments"])
  })

  test("keeps every call with what it was handed, in the order of the calls, the unscripted ones too", async () => {
    const source = new ScriptedSource()
    source.stream("issues").yields([ISSUE_A], [ISSUE_B])
    const { connector } = connect(source, { containers: ["issues"] })
    const [checked, read] = [new AbortController().signal, new AbortController().signal]

    await connector.check(checked)
    await connector.streams()
    await collect(connector.sync("issues", 1, WINDOW, read))
    await failureOf(collect(connector.sync("comments", null, { end: at(90) }, NEVER)))
    await connector.fetch("issues", [], NEVER)

    expect(source.calls).toEqual([
      { method: "check", signal: checked },
      { method: "streams" },
      { method: "sync", stream: "issues", cursor: 1, window: WINDOW, signal: read },
      { method: "sync", stream: "comments", cursor: null, window: { end: at(90) }, signal: NEVER },
      { method: "fetch", stream: "issues", items: [], signal: NEVER }
    ])
    // Held to identity apart: how a deep comparison tells one signal from another is the test runner's own affair.
    const signals = source.calls.map((call) => (call.method === "streams" ? undefined : call.signal))
    expect(signals[0]).toBe(checked)
    expect(signals[2]).toBe(read)
    expect(signals[3]).toBe(NEVER)
  })

  test("keeps a sync and a listing among its calls when they are called, whether or not either is ever read", () => {
    const source = new ScriptedSource()
    const { connector } = connect(source)

    connector.sync("issues", null, WINDOW, NEVER)
    connector.listIds("issues", null, NEVER)

    expect(source.calls.map((call) => call.method)).toEqual(["sync", "listIds"])
  })

  test("keeps its calls and how often each failure was thrown for a connector it builds later, as for the ones before", async () => {
    const source = new ScriptedSource()
    const limited = new RateLimitedError(null)
    source.stream("issues").yields({ fail: limited }, [ISSUE_A])
    const first = connect(source).connector
    const failure = await failureOf(collect(first.sync("issues", null, WINDOW, NEVER)))

    const later = connect(source).connector
    const batches = await collect(later.sync("issues", null, WINDOW, NEVER))
    await first.streams()

    expect(failure).toBe(limited)
    // What a second core that is started on the same source finds: the failure stays spent, and the calls go on in the one list.
    expect(batches).toEqual([{ events: [ISSUE_A], cursor: 2, failures: [] }])
    expect(source.calls.map((call) => call.method)).toEqual(["sync", "sync", "streams"])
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
    const told = connect(new ScriptedSource({ source: "linear", capabilities: { listed: ["issue"], pollSeconds: 120 } })).connector

    expect(plain.source).toBe("scripted")
    expect(plain.capabilities).toEqual({ incremental: true, fidelity: "upsert", push: false, listed: [], pollSeconds: 60 })
    expect(told.source).toBe("linear")
    expect(told.capabilities).toEqual({ incremental: true, fidelity: "upsert", push: false, listed: ["issue"], pollSeconds: 120 })
    expect(plain.subscribe).toBeUndefined()
  })

  test("has a list of its own of the kinds it lists: what is written into one source's list shows in no source built later", () => {
    const first = connect(new ScriptedSource()).connector

    first.capabilities.listed.push("issue")
    const later = connect(new ScriptedSource()).connector

    expect(first.capabilities.listed).toEqual(["issue"])
    expect(later.capabilities.listed).toEqual([])
  })

  test("builds a connector that lacks its listing through an entry that wraps the source's own: the member is there and undefined", () => {
    const { entry } = new ScriptedSource()
    const wrapped: ConnectorEntry<"fixture"> = { ...entry, build: (options) => ({ ...entry.build(options), listIds: undefined }) }

    const whole = build(entry).connector
    const without = build(wrapped).connector

    expect([typeof whole.fetch, typeof whole.listIds]).toEqual(["function", "function"])
    expect([typeof without.fetch, without.listIds]).toEqual(["function", undefined])
    // Why whoever asks a connector for a capability compares the member with undefined, and never asks with `in`.
    expect("listIds" in without).toBe(true)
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

  test("hands a test the registry it stands in: every real connector, and itself in the fixture's place", () => {
    const source = new ScriptedSource()
    const real = new Map<string, unknown>(Object.entries(CONNECTORS))

    const { registry } = source

    expect(Object.keys(registry)).toEqual(Object.keys(CONNECTORS))
    for (const [name, entry] of Object.entries(registry)) expect(entry).toBe(name === "fixture" ? source.entry : real.get(name))
    // The real connectors are left as they are: each read makes a registry of its own.
    expect(CONNECTORS.fixture).not.toBe(source.entry)
    expect(source.registry).not.toBe(registry)
    expectTypeOf(registry).toEqualTypeOf<ConnectorRegistry>()
  })

  // Every name is imported from the testing entry: one that the entry no longer exports fails the typecheck here.
  test("is scripted, and tells of its calls, in types that the testing entry exports by name", () => {
    expectTypeOf<ConstructorParameters<typeof ScriptedSource>[0]>().toEqualTypeOf<ScriptedSourceOptions | undefined>()
    expectTypeOf<Parameters<ScriptedStream["yields"]>>().toEqualTypeOf<SyncStep[]>()
    expectTypeOf<Parameters<ScriptedStream["lists"]>>().toEqualTypeOf<ListStep[]>()
    expectTypeOf<Parameters<ScriptedStream["fetches"]>>().toEqualTypeOf<CallStep[]>()
    expectTypeOf<Parameters<ScriptedStream["answers"]>>().toEqualTypeOf<[objectId: string, answer: FetchAnswer]>()
    expectTypeOf<Parameters<ScriptedSource["checks"]>>().toEqualTypeOf<[answer: ScriptedCheck]>()
    expectTypeOf<Parameters<ScriptedSource["checking"]>>().toEqualTypeOf<CallStep[]>()
    expectTypeOf<ScriptedSource["calls"]>().toEqualTypeOf<readonly ScriptedCall[]>()
    expectTypeOf<SyncStep>().toEqualTypeOf<SourceEvent[] | ScriptedBatch | ScriptedPause | ScriptedFailure>()
  })
})
