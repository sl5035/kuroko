import { EVENTS, JSON_RPC_SUCCESS_RESPONSE_SCHEMA, JSON_RPC_VERSION, type MethodName, type MethodResult, METHODS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { CheckResult } from "../../src/connectors/contract"
import { UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS, type ConnectorEntry } from "../../src/connectors/registry"
import { checkHandlers, checkRequest } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { drain, enqueue, type RunSummary } from "../../src/ingest/jobs"
import { syncStream } from "../../src/ingest/sync"
import { KurokoError } from "../../src/platform/errors"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { sourcesHandlers, type SourcesDependencies } from "../../src/server/sources"
import {
  insertAccount,
  insertManagedAccount,
  leaseJob,
  listStreams,
  markStreamError,
  markStreamOk,
  openJob,
  readAccount,
  readAccountState,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  saveCursor,
  type AccountIdentity,
  type CheckAnswer,
  type SourceAccount
} from "../../src/store/index"
import { createTestPlatform, ScriptedSource } from "../../src/testing/index"
import {
  ACCOUNT,
  append,
  at,
  comment,
  deriveQueued,
  document,
  message,
  MINUTE,
  NEVER,
  openBench,
  pagedConnector,
  rows,
  type Bench
} from "../ingest/support"
import { errorOf, greetedPeer, HEALTH, listeningPeer, type Peer, requestOf, serveRpc, successOf } from "./support"

type Listed = MethodResult<"sources.list">["accounts"][number]

/** What a test may choose of the core whose sources methods it calls. */
interface Served {
  /** The secrets the core holds; none when omitted. */
  secrets: Secrets
  /** Whether the core serves the development methods; it does when omitted. */
  devMethods: boolean
  /** What the registry holds for the tracker: its own entry when omitted, a wrapped one where a test holds an answer back. */
  entry(tracker: ScriptedSource): ConnectorEntry<"fixture">
}

// How an account the core does not run is listed, whatever it stores: nothing of it is the core's to choose, check or hold.
const UNMANAGED = {
  managed: false,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [],
  candidate: null
}
const WORK = { accountId: ACCOUNT, source: "fixture", label: "A made-up workspace", status: "connected", ...UNMANAGED }
const NOTHING_HELD = { streams: [], events: 0, chunks: 0, failures: 0 }
// What a stream says of its reading while no run has touched it, and what no job fills in for it yet.
const NOT_READ = { lastOkAt: null, lastError: null }
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null }

// Two ids of the form a core draws for the accounts it connects: a source's secret is named after such an id.
const OWN = "01JE0ACCT0000000000000000A"
const OTHER = "01JE0ACCT0000000000000000B"
const TOKEN = "made-up-quoll-token"
const OTHER_TOKEN = "made-up-numbat-token"
/** An account as the core stores one it has just connected itself, a minute after the bench's own. */
const OWN_ACCOUNT: SourceAccount = {
  id: OWN,
  source: "fixture",
  label: "The tracker",
  config: { containers: [], since: null, options: {} },
  status: "connected",
  createdAt: at(1)
}
/** How that account is listed until a check has ended and what it reads is chosen. */
const AS_CONNECTED = {
  accountId: OWN,
  source: "fixture",
  label: "The tracker",
  status: "connected",
  managed: true,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [{ slot: "token", held: false }],
  candidate: null,
  ...NOTHING_HELD
}
const MAYA: AccountIdentity = { ref: "linear:user:u-maya", name: "Maya Okafor" }
/** What a source said of a credential that lacks a permission and runs out, with the two teams it can still read. */
const LACKING: CheckAnswer = {
  problem: "forbidden",
  missing: ["issues:read"],
  containers: [
    { id: "team-quoll", name: "Quoll Works", visibility: "private" },
    { id: "team-numbat", name: "Numbat Yard", visibility: "public" }
  ],
  expiresAt: at(600)
}

// Who the tracker's check names, and what it says of a credential until a test scripts another answer: both its streams can be chosen.
const SCRIPTED: AccountIdentity = { ref: "linear:user:scripted", name: "Scripted Person" }
const OFFERED: CheckAnswer = {
  problem: null,
  missing: [],
  containers: [
    { id: "issues", name: "issues", visibility: "public" },
    { id: "comments", name: "comments", visibility: "public" }
  ],
  expiresAt: null
}
const JANUARY = "2026-01-01T00:00:00.000Z"
const JUNE = "2026-06-01T00:00:00.000Z"

const NOT_THE_CORES = "no account of that id is the core's to change"
const ANOTHER_HELD =
  "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"
const NOT_CHECKED = "the account's credential has not passed a check: check it first"
// An event that says an account changed, as it travels to a connection that asked to hear of it.
const CHANGED_SCHEMA = z.strictObject({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal("sources.changed"),
  params: EVENTS["sources.changed"].params
})

/**
 * The sources methods on a socket, over the bench's store, with a tracker in the fixture's place and the secrets the test
 * brings. The handlers' clock, random source and log are the bench's; `logs` are theirs and the server's.
 */
async function serving(bench: Bench = openBench(), served: Partial<Served> = {}) {
  const { secrets = memorySecrets(), devMethods = true, entry = (scripted) => scripted.entry } = served
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  let woken = 0
  const dependencies: SourcesDependencies = {
    ...createTestPlatform({ clock: bench.clock, random: bench.random, logger: bench.logger, secrets }),
    db: bench.db,
    connectors: { ...CONNECTORS, fixture: entry(tracker) },
    devMethods,
    wake: () => void (woken += 1)
  }
  const { rpc, socketPath, logger } = await serveRpc(sourcesHandlers(dependencies))
  const peer = await greetedPeer(socketPath)
  const listener = await listeningPeer(socketPath, ["sources.changed"])
  let looks = 0
  const list = (): Promise<unknown> => peer.request(1, "sources.list", {})
  /** How often the background work was told that jobs may wait, since this was last asked. */
  function wakes(): number {
    const since = woken
    woken = 0
    return since
  }
  /** Runs the checks that are queued to their end, as the background work does: the job tells on the socket the methods are served on. */
  function check(): Promise<RunSummary> {
    const onChanged = (accountId: string): void => rpc.publish("sources.changed", { accountIds: [accountId] })
    return drain(bench, checkHandlers({ ...dependencies, onChanged }))
  }
  /** The account of that id as the method lists it now. */
  async function listed(accountId: string): Promise<Listed | undefined> {
    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await list())
    return METHODS["sources.list"].result.parse(result).accounts.find((account) => account.accountId === accountId)
  }
  /** The accounts each event named that a listening connection was sent since this was last asked, in the order it heard them. */
  async function told(): Promise<string[][]> {
    const id = `look-${looks++}`
    const heard: string[][] = []
    // What was sent to the connection before this call reaches it ahead of the call's answer, which ends the look.
    listener.sendJson(requestOf(id, "health", {}))
    for (;;) {
      const arrived = await listener.nextJson()
      const event = CHANGED_SCHEMA.safeParse(arrived)
      if (!event.success) {
        expect(arrived).toEqual(successOf(id, HEALTH))
        return heard
      }
      heard.push(event.data.params.accountIds)
    }
  }
  return { bench, tracker, secrets, peer, logger, logs: [bench.logger, logger], list, listed, told, wakes, check }
}

/** The methods over a bench that holds an account the core connected itself, whose token it holds. */
async function servingHeld(stored: Partial<SourceAccount> = {}, served: Partial<Served> = {}) {
  const bench = openBench()
  insertManagedAccount(bench.db, { ...OWN_ACCOUNT, ...stored })
  return serving(bench, { secrets: memorySecrets({ [`source.${OWN}.token`]: TOKEN }), ...served })
}

/** The same once a check of that account has passed: it named the tracker's own person and offered its two streams. */
async function servingChecked(stored: Partial<SourceAccount> = {}, served: Partial<Served> = {}) {
  const methods = await servingHeld(stored, served)
  methods.tracker.stream("comments")
  await methods.peer.request("check", "sources.check", { accountId: OWN })
  await methods.check()
  // What the check told and woke is not what a test counts of the calls that follow it.
  await methods.told()
  methods.wakes()
  return methods
}

/**
 * Holds back what a tracker's connectors answer `streams()` with, from `hold()` until `open()`: the one moment in which
 * a method waits on a connector, and another call is served meanwhile. With nothing held they answer at once.
 */
function gated() {
  let waiting: Promise<void> | undefined
  let release = (): void => {}
  return {
    entry: (tracker: ScriptedSource): ConnectorEntry<"fixture"> => ({
      ...tracker.entry,
      build(options) {
        const connector = tracker.entry.build(options)
        return {
          ...connector,
          async streams() {
            await waiting
            return connector.streams()
          }
        }
      }
    }),
    hold(): void {
      waiting = new Promise((resolve) => {
        release = resolve
      })
    },
    open(): void {
      release()
      waiting = undefined
    }
  }
}

/** The reads of streams the queue holds, by key, each as it is stored. */
function reads({ db }: Bench): unknown[] {
  return db.all("SELECT kind, key, payload_json AS payload, status, run_at AS runAt FROM job WHERE kind = 'sync' ORDER BY key")
}

/** A read of a stream of the core's own account as the queue holds it, asked for at `runAt` and not begun. */
function read(stream: string, runAt: string) {
  return { kind: "sync", key: `${OWN}:${stream}`, payload: JSON.stringify({ accountId: OWN, stream }), status: "pending", runAt }
}

/** Where the store holds each stream of the core's own account to have been read to, by name. */
function streamRows({ db }: Bench): unknown[] {
  return db.all(
    `SELECT stream, cursor_json AS cursorJson, window_end AS windowEnd, last_ok_at AS lastOkAt, reconcile, updated_at AS updatedAt
     FROM sync_stream WHERE account_id = ? ORDER BY stream`,
    OWN
  )
}

/** Sets what the core's own account reads, and fails the test unless the call is answered. */
async function choose(peer: Peer, containers: string[], since: string | null = null): Promise<void> {
  expect(await peer.request("choice", "sources.configure", { accountId: OWN, containers, since })).toEqual(successOf("choice", {}))
}

/** The id of the account a call of sources.connect answered with. */
function connected(answer: unknown): string {
  return METHODS["sources.connect"].result.parse(JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(answer).result).accountId
}

/** Orders two listed accounts as a listing does those of one moment: by their ids. */
function byId(first: { accountId: string }, second: { accountId: string }): number {
  return first.accountId < second.accountId ? -1 : 1
}

// Every method that names an account, with a call an account the core runs would be answered for.
const NAMING_AN_ACCOUNT: [method: MethodName, params: (accountId: string) => unknown][] = [
  ["sources.setSecret", (accountId) => ({ accountId, slot: "token", value: TOKEN })],
  ["sources.check", (accountId) => ({ accountId })],
  ["sources.configure", (accountId) => ({ accountId, containers: [], since: null })]
]
// The four kinds of account that are not the core's to change: what puts one of each into a bench, and answers its id.
const UNOWNED: [kind: string, stored: (bench: Bench) => string][] = [
  ["an id no account has", () => OTHER],
  [
    "the account of kept meetings",
    ({ db }) => {
      insertAccount(db, { id: "meetings", source: "meeting", label: "Meetings", config: {}, status: "connected", createdAt: at(1) })
      return "meetings"
    }
  ],
  [
    "the account of a loaded workspace",
    ({ db }) => {
      const config = { path: "/made-up/workspaces/small" }
      insertAccount(db, { id: "fixture-small", source: "fixture", label: "small", config, status: "connected", createdAt: at(1) })
      return "fixture-small"
    }
  ],
  [
    "an account the core ran whose removal was asked for",
    (bench) => {
      insertManagedAccount(bench.db, OWN_ACCOUNT)
      disconnectAccount(bench, OWN)
      return OWN
    }
  ]
]

describe("sources.list", () => {
  test("lists an account that has read nothing yet, with no streams and nothing held", async () => {
    const { list } = await serving()

    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
  })

  test("lists no account when none is connected", async () => {
    const bench = openBench()
    bench.db.run("DELETE FROM source_account")

    expect(await (await serving(bench)).list()).toEqual(successOf(1, { accounts: [] }))
  })

  test("counts an account's events, every version of every object, its chunks and its failed items", async () => {
    const bench = openBench()
    const edited = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
    append(bench, [message("m1"), edited, document("doc-1", { text: "# One\n\nFirst.\n\n# Two\n\nSecond.\n" })], {
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "http_500" }]
    })
    await deriveQueued(bench)

    expect(await (await serving(bench)).list()).toMatchObject({ result: { accounts: [{ events: 3, chunks: 3, failures: 1 }] } })
  })

  test("lists each stream by name with when it was last read to its end, and the code of what stopped it since", async () => {
    const bench = openBench()
    const account = { id: ACCOUNT }
    const quiet = pagedConnector([[message("m1")]])
    await syncStream(bench, { account, connector: quiet.connector, stream: "channel:random", signal: NEVER })
    bench.clock.advance(MINUTE)
    const broken = pagedConnector([[message("m2")], [message("m3")]], { after: 1, error: new KurokoError("the made-up source went away") })
    await syncStream(bench, { account, connector: broken.connector, stream: "channel:launch", signal: NEVER }).catch(() => {})
    const reset = Object.assign(new Error("reset by okapi-word"), { code: "ECONNRESET" })
    const stuck = pagedConnector([[message("m4")]], { after: 0, error: reset })
    await syncStream(bench, { account, connector: stuck.connector, stream: "channel:alerts", signal: NEVER }).catch(() => {})

    const { list, logger } = await serving(bench)

    expect(await list()).toMatchObject({
      result: {
        accounts: [
          {
            streams: [
              { stream: "channel:alerts", lastOkAt: null, lastError: "ECONNRESET" },
              { stream: "channel:launch", lastOkAt: null, lastError: "KurokoError" },
              { stream: "channel:random", lastOkAt: at(0), lastError: null }
            ],
            events: 2
          }
        ]
      }
    })
    logger.assertNoContent(["okapi-word", "rollout"])
  })

  test("lists the accounts oldest first, each with what is its own", async () => {
    const bench = openBench()
    insertAccount(bench.db, {
      id: "acct-early",
      source: "linear",
      label: "An earlier one",
      config: {},
      status: "paused",
      createdAt: at(-5)
    })
    insertAccount(bench.db, { id: "acct-late", source: "github", label: "A later one", config: {}, status: "error", createdAt: at(5) })
    append(bench, [message("m1")])
    append(bench, [message("m1"), message("m2")], { accountId: "acct-late" })

    expect(await (await serving(bench)).list()).toEqual(
      successOf(1, {
        accounts: [
          { accountId: "acct-early", source: "linear", label: "An earlier one", status: "paused", ...UNMANAGED, ...NOTHING_HELD },
          { ...WORK, streams: [{ stream: "channel:launch", ...NOT_READ, ...NOT_RUN }], events: 1, chunks: 0, failures: 0 },
          {
            accountId: "acct-late",
            source: "github",
            label: "A later one",
            status: "error",
            ...UNMANAGED,
            streams: [{ stream: "channel:launch", ...NOT_READ, ...NOT_RUN }],
            events: 2,
            chunks: 0,
            failures: 0
          }
        ]
      })
    )
  })

  test("leaves out an account from the moment its removal is asked for, though what was read through it is still there", async () => {
    const bench = openBench()
    insertAccount(bench.db, {
      id: "acct-going",
      source: "linear",
      label: "On its way out",
      config: {},
      status: "connected",
      createdAt: at(1)
    })
    append(bench, [message("m1"), document("doc-1")], { accountId: "acct-going" })
    const { list } = await serving(bench)
    const before = await list()

    disconnectAccount(bench, "acct-going")

    expect(before).toMatchObject({ result: { accounts: [{ accountId: ACCOUNT }, { accountId: "acct-going", events: 2 }] } })
    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
    expect(bench.db.all("SELECT 1 FROM source_event WHERE account_id = 'acct-going'")).toHaveLength(2)
  })

  test("lists an account the core runs with what it reads, who it acts as, its last check and whether each secret is held", async () => {
    const bench = openBench()
    const secrets = memorySecrets()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    const { list, listed } = await serving(bench, { secrets })
    const connected = await list()
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll", "team-numbat"], since: at(-600), options: {} }, ["issues", "comments"])
    saveCheckAnswer(bench.db, OWN, { at: at(2), identity: MAYA, answer: LACKING })
    secrets.set(`source.${OWN}.token`, TOKEN)
    const setUp = await list()
    // A later check that could not be made leaves what the source last answered beside its own code.
    saveCheckError(bench.db, OWN, { error: "unavailable", at: at(3) })

    expect(connected).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }, AS_CONNECTED] }))
    expect(setUp).toEqual(
      successOf(1, {
        accounts: [
          { ...WORK, ...NOTHING_HELD },
          {
            ...AS_CONNECTED,
            configured: true,
            containers: ["team-quoll", "team-numbat"],
            since: at(-600),
            identity: MAYA,
            check: { at: at(2), error: null, answer: LACKING },
            secrets: [{ slot: "token", held: true }],
            streams: [
              { stream: "issues", ...NOT_READ, ...NOT_RUN },
              { stream: "comments", ...NOT_READ, ...NOT_RUN }
            ]
          }
        ]
      })
    )
    expect((await listed(OWN))?.check).toEqual({ at: at(3), error: "unavailable", answer: LACKING })
    // Whether a secret is held is all a listing says of it.
    expect(JSON.stringify(setUp)).not.toContain("quoll-token")
  })

  test("says that a secret is held only of the account and the slot it is held for", async () => {
    const bench = openBench()
    const secrets = memorySecrets({
      "openai.apiKey": "made-up-numbat-key",
      [`source.${OTHER}.token`]: TOKEN,
      [`candidate.${OWN}.token`]: TOKEN
    })
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    const { listed } = await serving(bench, { secrets })

    expect((await listed(OWN))?.secrets).toEqual([{ slot: "token", held: false }])
    expect((await listed(OTHER))?.secrets).toEqual([{ slot: "token", held: true }])
  })

  test("counts the events, the chunks and the failed items of an account the core runs as of any other", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    append(bench, [message("m1"), document("doc-1", { text: "# One\n\nFirst.\n\n# Two\n\nSecond.\n" })], {
      accountId: OWN,
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "http_500" }]
    })
    await deriveQueued(bench)
    const { listed } = await serving(bench)

    expect(await listed(OWN)).toMatchObject({ events: 2, chunks: 3, failures: 1 })
    expect(await listed(ACCOUNT)).toMatchObject({ events: 0, chunks: 0, failures: 0 })
  })

  test("lists the streams an account is set to read, in their order, read yet or not, and none it reads no more", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    markStreamError(bench.db, { accountId: OWN, stream: "archive" }, { error: "forbidden", at: at(6) })
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.streams).toEqual([
      { stream: "issues", lastOkAt: at(5), lastError: null, ...NOT_RUN },
      { stream: "comments", ...NOT_READ, ...NOT_RUN }
    ])
    // The stream that is read no more keeps its row: only the listing leaves it out.
    expect(listStreams(bench.db, OWN).map(({ stream, lastError }) => ({ stream, lastError }))).toEqual([
      { stream: "archive", lastError: "forbidden" },
      { stream: "issues", lastError: null }
    ])
  })

  test("lists what stopped the last run of a stream an account is set to read, as a code", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    markStreamError(bench.db, { accountId: OWN, stream: "issues" }, { error: "rate_limited", at: at(6) })
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", lastOkAt: at(5), lastError: "rate_limited", ...NOT_RUN }])
  })

  test("says of a check that it is under way or due, and not of one that waits for a later time", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    const { listed } = await serving(bench)
    const checking = async (): Promise<unknown> => [(await listed(OWN))?.checking, (await listed(OTHER))?.checking]
    const unasked = await checking()

    enqueue(bench, checkRequest(OWN))
    // As a check that is made once a day waits: for its time, a day on.
    enqueue(bench, { ...checkRequest(OTHER), delayMs: 86_400_000 })
    const asked = await checking()
    bench.clock.advance(86_399_999)
    const nearlyDue = await checking()
    bench.clock.advance(1)

    expect(unasked).toEqual([false, false])
    expect(asked).toEqual([true, false])
    expect(nearlyDue).toEqual([true, false])
    expect(await checking()).toEqual([true, true])
  })

  test("says that a check is under way while a runner holds its job, whatever the time the job was due at", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    enqueue(bench, { ...checkRequest(OWN), delayMs: 60_000 })
    const { listed } = await serving(bench)
    const waiting = (await listed(OWN))?.checking
    const job = openJob(bench.db, "check", OWN)

    const held = job !== undefined && leaseJob(bench.db, job.id, { until: at(5), at: at(0) })

    expect([waiting, held]).toEqual([false, true])
    expect(openJob(bench.db, "check", OWN)).toMatchObject({ status: "running", runAt: at(1) })
    expect((await listed(OWN))?.checking).toBe(true)
  })

  test("takes neither a job of another kind under the account's id nor a check that failed for good for a check under way", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    enqueue(bench, { kind: "sync", key: OWN, payload: {} })
    enqueue(bench, checkRequest(OWN))
    bench.db.run("UPDATE job SET status = 'failed' WHERE kind = 'check'")
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.checking).toBe(false)
  })

  test("lists an account the core does not run with nothing chosen and no secret, whatever it stores, and with every stream it holds", async () => {
    const bench = openBench()
    const loaded = { id: "fixture-made-up", source: "fixture", label: "made-up", status: "connected" } as const
    insertAccount(bench.db, { ...loaded, config: { path: "/made-up" }, createdAt: at(1) })
    // Stored as an account the core runs stores it: read as such, this one would say that a team was chosen and a check passed.
    insertAccount(bench.db, { ...OWN_ACCOUNT, config: { containers: ["team-quoll"], since: at(-600), options: {} }, createdAt: at(2) })
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: at(-600), options: {} }, ["issues"])
    saveCheckAnswer(bench.db, OWN, { at: at(2), identity: MAYA, answer: { ...LACKING, problem: null } })
    enqueue(bench, checkRequest(OWN))
    markStreamOk(bench.db, { accountId: OWN, stream: "zebra" }, { windowEnd: at(4), at: at(5) })
    markStreamError(bench.db, { accountId: OWN, stream: "archive" }, { error: "forbidden", at: at(6) })
    markStreamOk(bench.db, { accountId: loaded.id, stream: "docs" }, { windowEnd: at(4), at: at(5) })
    const { list } = await serving(bench, { secrets: memorySecrets({ [`source.${OWN}.token`]: TOKEN }) })

    expect(await list()).toEqual(
      successOf(1, {
        accounts: [
          { ...WORK, ...NOTHING_HELD },
          {
            accountId: loaded.id,
            source: "fixture",
            label: "made-up",
            status: "connected",
            ...UNMANAGED,
            ...NOTHING_HELD,
            streams: [{ stream: "docs", lastOkAt: at(5), lastError: null, ...NOT_RUN }]
          },
          {
            accountId: OWN,
            source: "fixture",
            label: "The tracker",
            status: "connected",
            ...UNMANAGED,
            ...NOTHING_HELD,
            streams: [
              { stream: "archive", lastOkAt: null, lastError: "forbidden", ...NOT_RUN },
              { stream: "zebra", lastOkAt: at(5), lastError: null, ...NOT_RUN }
            ]
          }
        ]
      })
    )
  })

  test("lists no secret for an account the core runs whose source the protocol does not name", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, source: "meeting" })
    const { list } = await serving(bench, { secrets: memorySecrets({ [`source.${OWN}.token`]: TOKEN }) })

    expect(await list()).toEqual(
      successOf(1, {
        accounts: [
          { ...WORK, ...NOTHING_HELD },
          { ...AS_CONNECTED, source: "meeting", secrets: [] }
        ]
      })
    )
  })

  test("lists an account the core runs under the status it is stored with, be that paused or error", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, status: "paused" })
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, status: "error", createdAt: at(2) })
    const { listed } = await serving(bench)

    expect([(await listed(OWN))?.status, (await listed(OTHER))?.status]).toEqual(["paused", "error"])
  })
})

describe("sources.connect", () => {
  test("stores an account of the source as the core's own, connected and not set up, and tells that it is there", async () => {
    const { bench, tracker, secrets, peer, told } = await serving()
    bench.clock.advance(MINUTE)

    const accountId = connected(await peer.request(1, "sources.connect", { source: "fixture" }))

    expect(accountId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(readAccount(bench.db, accountId)).toEqual({
      id: accountId,
      source: "fixture",
      label: "fixture",
      config: { containers: [], since: null, options: {} },
      status: "connected",
      createdAt: at(1)
    })
    expect(readAccountState(bench.db, accountId)).toEqual({ managed: true, configured: false, streams: [], identity: null, check: null })
    expect(await told()).toEqual([[accountId]])
    // Its connector was built once, to prove that one can be, and nothing was asked of the source or queued for it.
    expect(tracker.builds).toEqual([{ config: { containers: [], since: null, options: {} }, baseUrl: undefined }])
    expect(tracker.calls).toEqual([])
    expect(rows(bench.db, "job")).toEqual([])
    expect(secrets.names()).toEqual([])
    expect(bench.logger.records).toEqual([
      { level: "info", scope: "sources", event: "connected", fields: { accountId, source: "fixture" } }
    ])
  })

  test("gives two accounts connected in the same millisecond ids of their own", async () => {
    const { bench, peer, list, told } = await serving()
    bench.db.run("DELETE FROM source_account")

    const first = connected(await peer.request(1, "sources.connect", { source: "fixture" }))
    const second = connected(await peer.request(2, "sources.connect", { source: "fixture" }))

    expect(second).not.toBe(first)
    // Ten digits of the time, which was the same for both, and sixteen drawn for each.
    expect([first.slice(0, 10), first.length, second.length]).toEqual([second.slice(0, 10), 26, 26])
    expect(await told()).toEqual([[first], [second]])
    expect(await list()).toMatchObject({ result: { accounts: [{ accountId: first }, { accountId: second }].sort(byId) } })
  })

  test.each([
    ["have a member its source does not take", { path: "/made-up-wombat" }, "options: unrecognized_keys"],
    ["are no object", "made-up-wombat", "options: invalid_type"],
    ["are null", null, "options: invalid_type"]
  ])("refuses options that %s in the connector's words, and stores, logs and tells nothing", async (_label, options, issue) => {
    const { bench, tracker, peer, logs, told } = await serving()
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.connect", { source: "fixture", label: "The wombat tracker", options })

    expect(refusal).toEqual(errorOf(1, "invalid_params", `the fixture connector's config is invalid: ${issue}`))
    expect(rows(bench.db, "source_account")).toEqual(before)
    expect([tracker.builds, bench.logger.records, await told()]).toEqual([[], [], []])
    for (const log of logs) log.assertNoContent(["wombat"])
  })

  test("tells of no account, and logs none, that it could not store", async () => {
    const { bench, peer, list, told } = await serving()
    bench.db.exec("CREATE TRIGGER refuse_account BEFORE INSERT ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const refusal = await peer.request(1, "sources.connect", { source: "fixture" })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.connect failed inside the core"))
    expect([bench.logger.records, await told()]).toEqual([[], []])
    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
  })

  test("refuses a source that exists for development on a core that serves no development methods, and builds nothing", async () => {
    const { bench, tracker, peer, told } = await serving(openBench(), { devMethods: false })
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.connect", { source: "fixture" })

    expect(refusal).toEqual(errorOf(1, "not_found", "that source connects only on a core that serves the development methods"))
    expect(rows(bench.db, "source_account")).toEqual(before)
    expect([tracker.builds, bench.logger.records, await told()]).toEqual([[], [], []])
  })
})

describe("sources.setSecret", () => {
  const RECORD = { level: "info", scope: "sources", event: "secret_set", fields: { accountId: OWN, slot: "token" } }

  /** The methods over a bench that holds an account the core connected itself, which holds no secret yet. */
  async function servingOwn(stored: Partial<SourceAccount> = {}) {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, ...stored })
    return serving(bench)
  }

  test("tells that an account changed when a slot comes to be held", async () => {
    const { bench, secrets, peer, listed, told } = await servingOwn()
    const before = rows(bench.db, "source_account")

    const answer = await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect(answer).toEqual(successOf(1, {}))
    expect(await told()).toEqual([[OWN]])
    expect((await listed(OWN))?.secrets).toEqual([{ slot: "token", held: true }])
    // Held in memory under the account's and the slot's name, and nowhere in the store: the log names both and no more.
    expect(secrets.names().map((name) => [name, secrets.get(name)])).toEqual([[`source.${OWN}.token`, TOKEN]])
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect(bench.logger.records).toEqual([RECORD])
  })

  test("takes the same secret again, and changes, logs and tells nothing", async () => {
    const { bench, secrets, peer, logs, told } = await servingOwn()

    const first = await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    const again = await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect([first, again]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(secrets.get(`source.${OWN}.token`)).toBe(TOKEN)
    expect(bench.logger.records).toEqual([RECORD])
    expect(await told()).toEqual([[OWN]])
    for (const log of logs) log.assertNoContent(["quoll"])
  })

  test("takes another secret for a held slot while no check has named who the account acts as, and tells nothing", async () => {
    const { bench, secrets, peer, logs, told } = await servingOwn()
    // A check that the source refused names nobody: the credential it refused may still be set right.
    saveCheckAnswer(bench.db, OWN, {
      at: at(1),
      identity: null,
      answer: { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
    })
    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    const first = await told()

    const answer = await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: OTHER_TOKEN })

    expect(answer).toEqual(successOf(2, {}))
    expect(secrets.get(`source.${OWN}.token`)).toBe(OTHER_TOKEN)
    // The listing said that the slot is held before and says so still: there is nothing to tell.
    expect([first, await told()]).toEqual([[[OWN]], []])
    expect(bench.logger.records).toEqual([RECORD, RECORD])
    for (const log of logs) log.assertNoContent(["quoll", "numbat"])
  })

  test("refuses another secret for a held slot once a check has named who the account acts as, and keeps the one it holds", async () => {
    const { bench, secrets, peer, logs, told } = await servingOwn()
    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: { ...LACKING, problem: null } })
    const first = await told()

    const refusal = await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: OTHER_TOKEN })

    expect(refusal).toEqual(errorOf(2, "conflict", ANOTHER_HELD))
    expect(secrets.names().map((name) => [name, secrets.get(name)])).toEqual([[`source.${OWN}.token`, TOKEN]])
    expect([first, await told()]).toEqual([[[OWN]], []])
    expect(bench.logger.records).toEqual([RECORD])
    for (const log of logs) log.assertNoContent(["quoll", "numbat"])
  })

  test("takes the secret it holds again once a check has named who the account acts as, as at every hand-over", async () => {
    const { bench, secrets, peer, told } = await servingOwn()
    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: { ...LACKING, problem: null } })

    const answer = await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect(answer).toEqual(successOf(2, {}))
    expect(secrets.get(`source.${OWN}.token`)).toBe(TOKEN)
    expect([bench.logger.records, await told()]).toEqual([[RECORD], [[OWN]]])
  })

  // A core that starts holds no secret, whatever its accounts stored before: the first one it is handed is the account's own.
  test("takes a secret for a slot that holds nothing though a check has named who the account acts as, and tells", async () => {
    const { bench, secrets, peer, told } = await servingOwn()
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: { ...LACKING, problem: null } })

    const answer = await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect(answer).toEqual(successOf(1, {}))
    expect(secrets.get(`source.${OWN}.token`)).toBe(TOKEN)
    expect([bench.logger.records, await told()]).toEqual([[RECORD], [[OWN]]])
  })

  test.each(["paused", "error"] as const)("takes a secret for an account whose status is %s as for one that is read", async (status) => {
    const { secrets, peer, told } = await servingOwn({ status })

    expect(await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })).toEqual(successOf(1, {}))
    expect([secrets.get(`source.${OWN}.token`), await told()]).toEqual([TOKEN, [[OWN]]])
  })

  test("keeps each account's secret under its own name, and tells of the one that was handed it", async () => {
    const { bench, secrets, peer, told } = await servingOwn()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })

    await peer.request(1, "sources.setSecret", { accountId: OTHER, slot: "token", value: OTHER_TOKEN })
    await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect(secrets.names().map((name) => [name, secrets.get(name)])).toEqual([
      [`source.${OTHER}.token`, OTHER_TOKEN],
      [`source.${OWN}.token`, TOKEN]
    ])
    expect(await told()).toEqual([[OTHER], [OWN]])
  })

  test("refuses a slot the account's source does not keep", async () => {
    const { bench, secrets, peer, logs, told } = await servingOwn({ source: "meeting" })

    const refusal = await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "sources.setSecret params are invalid: slot: the account's source keeps no secret there")
    )
    expect([secrets.names(), bench.logger.records, await told()]).toEqual([[], [], []])
    for (const log of logs) log.assertNoContent(["quoll"])
  })
})

describe("sources.check", () => {
  const CHECK = { kind: "check", key: OWN, payload: JSON.stringify({ accountId: OWN }), status: "pending" }

  /** The checks the queue holds, as it stores them. */
  function checks({ db }: Bench): unknown[] {
    return db.all("SELECT kind, key, payload_json AS payload, status, run_at AS runAt FROM job WHERE kind = 'check' ORDER BY key")
  }

  test("asks for one check however often it is asked, and says that one is under way", async () => {
    const { bench, tracker, peer, listed, told, wakes, check } = await servingHeld()
    const unasked = await listed(OWN)

    const first = await peer.request(1, "sources.check", { accountId: OWN })
    bench.clock.advance(MINUTE)
    const again = await peer.request(2, "sources.check", { accountId: OWN })

    expect([first, again]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(unasked).toMatchObject({ checking: false, check: null })
    expect(await listed(OWN)).toMatchObject({ checking: true, check: null, identity: null })
    expect(rows(bench.db, "job")).toHaveLength(1)
    expect(checks(bench)).toEqual([{ ...CHECK, runAt: at(0) }])
    // Each call told that a check is under way and woke the background work: neither asked the source anything itself.
    expect([await told(), wakes(), tracker.calls, bench.logger.records]).toEqual([[[OWN], [OWN]], 2, [], []])

    expect(await check()).toEqual({ done: 1, failed: 0 })

    expect(await listed(OWN)).toMatchObject({
      checking: false,
      identity: SCRIPTED,
      check: { at: at(1), error: null, answer: { ...OFFERED, containers: [OFFERED.containers[0]] } }
    })
    expect([tracker.calls.map((call) => call.method), await told(), rows(bench.db, "job")]).toEqual([["check"], [[OWN]], []])
  })

  test("has a check that waits for a later time made now", async () => {
    const { bench, peer, listed, told } = await servingHeld()
    // As a check that is made once a day waits: for its time, a day on.
    enqueue(bench, { ...checkRequest(OWN), delayMs: 86_400_000 })
    bench.clock.advance(MINUTE)
    const waiting = [(await listed(OWN))?.checking, checks(bench)]

    const answer = await peer.request(1, "sources.check", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    expect(waiting).toEqual([false, [{ ...CHECK, runAt: at(24 * 60) }]])
    expect([(await listed(OWN))?.checking, checks(bench)]).toEqual([true, [{ ...CHECK, runAt: at(1) }]])
    expect(await told()).toEqual([[OWN]])
  })

  test.each(["paused", "error"] as const)("asks for a check of an account whose status is %s as of one that is read", async (status) => {
    const { peer, listed, told, check } = await servingHeld({ status })

    expect(await peer.request(1, "sources.check", { accountId: OWN })).toEqual(successOf(1, {}))
    await check()

    expect(await listed(OWN)).toMatchObject({
      status,
      checking: false,
      identity: SCRIPTED,
      check: { error: null, answer: { problem: null } }
    })
    expect(await told()).toEqual([[OWN], [OWN]])
  })

  test("asks for a check though no secret is held: the check then stores nothing, and tells that it ended", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    const { peer, listed, told, check } = await serving(bench)

    const answer = await peer.request(1, "sources.check", { accountId: OWN })
    const asked = await listed(OWN)
    await check()

    expect(answer).toEqual(successOf(1, {}))
    expect(asked).toEqual({ ...AS_CONNECTED, checking: true })
    expect(await listed(OWN)).toEqual(AS_CONNECTED)
    expect(await told()).toEqual([[OWN], [OWN]])
  })
})

describe("sources.configure", () => {
  const NOTHING_CHOSEN = { containers: [], since: null, options: {} }
  const REFUSED: CheckResult = { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
  const LACKS: CheckResult = { ...OFFERED, problem: "forbidden", identity: SCRIPTED, missing: ["issues:read"] }
  // A stream as the store holds it once a run has read it to the end of its window.
  const READ = { cursorJson: '{"line":2}', windowEnd: at(4), lastOkAt: at(5), reconcile: 0, updatedAt: at(5) }

  /** Has the store hold that a run read each of these streams of the core's own account to the end of its window. */
  function markRead({ db }: Bench, ...streams: string[]): void {
    for (const stream of streams) {
      saveCursor(db, { accountId: OWN, stream }, { cursor: { line: 2 }, windowEnd: at(4), at: at(4) })
      markStreamOk(db, { accountId: OWN, stream }, { windowEnd: at(4), at: at(5) })
    }
  }

  test("stores what was chosen with the streams that makes, queues a read of each, wakes the background work and tells", async () => {
    const { bench, tracker, peer, listed, told, wakes } = await servingChecked()
    const logged = [...bench.logger.records]
    const [built, asked] = [tracker.builds.length, tracker.calls.length]
    bench.clock.advance(MINUTE)

    const answer = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["comments", "issues"], since: JUNE })

    expect(answer).toEqual(successOf(1, {}))
    expect(readAccount(bench.db, OWN)).toEqual({ ...OWN_ACCOUNT, config: { containers: ["comments", "issues"], since: JUNE, options: {} } })
    // The streams are the connector's answer, in the order it named them, which is not the order the containers were chosen in.
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: true, streams: ["issues", "comments"], identity: SCRIPTED })
    expect(reads(bench)).toEqual([read("comments", at(1)), read("issues", at(1))])
    expect(await listed(OWN)).toMatchObject({
      configured: true,
      containers: ["comments", "issues"],
      since: JUNE,
      streams: [
        { stream: "issues", ...NOT_READ, ...NOT_RUN },
        { stream: "comments", ...NOT_READ, ...NOT_RUN }
      ]
    })
    expect([await told(), wakes()]).toEqual([[[OWN]], 1])
    // One connector was built, from what was chosen, and asked for its streams and nothing else. No record names what was chosen.
    expect(tracker.builds.slice(built)).toEqual([
      { config: { containers: ["comments", "issues"], since: JUNE, options: {} }, baseUrl: undefined }
    ])
    expect(tracker.calls.slice(asked)).toEqual([{ method: "streams" }])
    expect(bench.logger.records).toEqual(logged)
  })

  test.each<[string, (CheckResult | Error | null)[]]>([
    ["no check has ended", []],
    ["the one check could not be made", [new UnavailableError()]],
    ["the last answer is a refusal", [null, REFUSED]],
    ["the last answer lacks a permission", [null, LACKS]]
  ])("answers conflict while %s, and stores and queues nothing", async (_state, answers) => {
    const { bench, tracker, peer, told, wakes, check } = await servingHeld()
    tracker.stream("comments")
    // Each check in turn: null is one that passes, as the tracker's do until a test scripts another.
    for (const answer of answers) {
      if (answer !== null) tracker.checks(answer)
      await peer.request("check", "sources.check", { accountId: OWN })
      await check()
    }
    await told()
    wakes()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...tracker.builds], [...bench.logger.records]]

    const refusal = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: null })

    expect(refusal).toEqual(errorOf(1, "conflict", NOT_CHECKED))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), tracker.builds, bench.logger.records]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("is answered while a later check could not be made, since what the source last said still stands", async () => {
    const { bench, tracker, peer, listed, check } = await servingChecked()
    tracker.checking({ fail: new UnavailableError() })
    await peer.request("check", "sources.check", { accountId: OWN })
    await check()

    await choose(peer, ["issues"])

    expect(await listed(OWN)).toMatchObject({ configured: true, containers: ["issues"], check: { error: "unavailable", answer: OFFERED } })
    expect(reads(bench)).toEqual([read("issues", at(0))])
  })

  test("refuses an id the last check did not offer, by its place and not its text", async () => {
    const { bench, tracker, peer, logs, told, wakes } = await servingChecked()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...tracker.builds]]

    const second = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues", "made-up-wombat"], since: null })
    const first = await peer.request(2, "sources.configure", {
      accountId: OWN,
      containers: ["made-up-wombat", "made-up-numbat"],
      since: JUNE
    })

    expect(second).toEqual(
      errorOf(1, "invalid_params", "sources.configure params are invalid: containers.1: not offered by the last check")
    )
    expect(first).toEqual(errorOf(2, "invalid_params", "sources.configure params are invalid: containers.0: not offered by the last check"))
    expect(JSON.stringify([first, second])).not.toMatch(/wombat|numbat/)
    for (const log of logs) log.assertNoContent(["wombat", "numbat"])
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), tracker.builds]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("takes only what the last answer offered, and not what an earlier check did and the source offers no more", async () => {
    const { tracker, peer, check } = await servingChecked()
    tracker.checks({ ...OFFERED, identity: SCRIPTED, containers: [{ id: "issues", name: "issues", visibility: "public" }] })
    await peer.request("check", "sources.check", { accountId: OWN })
    await check()

    const refusal = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues", "comments"], since: null })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "sources.configure params are invalid: containers.1: not offered by the last check")
    )
  })

  test("stores an id once however often it is given, and takes an empty list", async () => {
    const { bench, peer, listed, told, wakes } = await servingChecked()

    const nothing = await peer.request(1, "sources.configure", { accountId: OWN, containers: [], since: null })
    const chosenNothing = [readAccount(bench.db, OWN)?.config, readAccountState(bench.db, OWN), await listed(OWN), rows(bench.db, "job")]
    const twice = await peer.request(2, "sources.configure", { accountId: OWN, containers: ["issues", "comments", "issues"], since: null })

    expect([nothing, twice]).toEqual([successOf(1, {}), successOf(2, {})])
    // Nothing chosen is a choice: the account is set up, reads no stream, and has nothing queued.
    expect(chosenNothing).toEqual([
      NOTHING_CHOSEN,
      expect.objectContaining({ configured: true, streams: [] }),
      expect.objectContaining({ configured: true, containers: [], streams: [] }),
      []
    ])
    expect(readAccount(bench.db, OWN)?.config).toEqual({ containers: ["issues", "comments"], since: null, options: {} })
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: true, streams: ["issues", "comments"] })
    expect(reads(bench)).toEqual([read("comments", at(0)), read("issues", at(0))])
    expect([await told(), wakes()]).toEqual([[[OWN], [OWN]], 2])
  })

  test("reads a container no more once it is not chosen, and keeps what was read of it", async () => {
    const { bench, peer, listed } = await servingChecked()
    await choose(peer, ["issues", "comments"])
    append(bench, [comment("c1")], { accountId: OWN, stream: "comments", cursor: { line: 2 } })
    const queued = bench.db.all("SELECT * FROM job WHERE kind = 'sync' ORDER BY key")
    const [events, streams] = [rows(bench.db, "source_event"), rows(bench.db, "sync_stream")]
    bench.clock.advance(MINUTE)

    await choose(peer, ["issues"])

    expect(queued).toMatchObject([{ key: `${OWN}:comments` }, { key: `${OWN}:issues` }])
    // The read of the stream that stays is the very job it was: neither asked for anew nor put off.
    expect(bench.db.all("SELECT * FROM job WHERE kind = 'sync'")).toEqual([queued[1]])
    expect(streams).toMatchObject([{ stream: "comments", cursor_json: '{"line":2}' }])
    expect([rows(bench.db, "source_event"), rows(bench.db, "sync_stream")]).toEqual([events, streams])
    expect(await listed(OWN)).toMatchObject({ containers: ["issues"], streams: [{ stream: "issues", ...NOT_READ, ...NOT_RUN }], events: 1 })
  })

  test.each([
    ["an earlier time", JUNE, JANUARY],
    ["no time at all, which reads everything", JUNE, null]
  ])("a since that moves to %s has the streams that were read before read again from their start", async (_where, from, to) => {
    const { bench, peer } = await servingChecked()
    await choose(peer, ["issues", "comments"], from)
    markRead(bench, "issues", "comments")
    const before = streamRows(bench)
    bench.clock.advance(10 * MINUTE)

    await choose(peer, ["issues", "comments"], to)

    expect(before).toEqual([
      { stream: "comments", ...READ },
      { stream: "issues", ...READ }
    ])
    // The cursor goes and the stream is marked: how far it was read, and when it last was, stay.
    expect(streamRows(bench)).toEqual([
      { stream: "comments", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(10) },
      { stream: "issues", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(10) }
    ])
    expect(reads(bench)).toEqual([read("comments", at(0)), read("issues", at(0))])
  })

  test.each([
    ["a later time", JANUARY, JUNE],
    ["the time it was", JUNE, JUNE],
    ["a time, where everything was read", null, JUNE],
    ["no time at all, as before", null, null]
  ])("a since that moves to %s leaves the streams where they were read to", async (_where, from, to) => {
    const { bench, peer, listed } = await servingChecked()
    await choose(peer, ["issues", "comments"], from)
    markRead(bench, "issues", "comments")
    bench.clock.advance(10 * MINUTE)

    await choose(peer, ["issues", "comments"], to)

    expect(streamRows(bench)).toEqual([
      { stream: "comments", ...READ },
      { stream: "issues", ...READ }
    ])
    expect((await listed(OWN))?.since).toBe(to)
  })

  // No method leaves an account that was never set up with a time or a stream that was read: the store is given both here,
  // so that only its never having been set up keeps the stream where it is.
  test("the first choice of an account restarts nothing", async () => {
    const { bench, peer } = await servingChecked({ config: { ...NOTHING_CHOSEN, since: JUNE } })
    markRead(bench, "issues")

    await choose(peer, ["issues"], JANUARY)

    expect(streamRows(bench)).toEqual([{ stream: "issues", ...READ }])
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: true, streams: ["issues"] })
  })

  test("a container that is not chosen when since moves earlier is read again from its start as well", async () => {
    const { bench, peer } = await servingChecked()
    const restarted = { ...READ, cursorJson: null, reconcile: 1, updatedAt: at(1) }
    await choose(peer, ["issues", "comments"], JUNE)
    markRead(bench, "issues", "comments")

    await choose(peer, ["issues"], JUNE)
    const narrowed = [streamRows(bench), reads(bench)]
    bench.clock.advance(MINUTE)
    await choose(peer, ["issues"], JANUARY)
    const earlier = [streamRows(bench), reads(bench)]
    bench.clock.advance(MINUTE)
    await choose(peer, ["issues", "comments"], JANUARY)

    // Left out with the time unchanged, the stream keeps its cursor: chosen again then, it would go on from there.
    expect(narrowed).toEqual([
      [
        { stream: "comments", ...READ },
        { stream: "issues", ...READ }
      ],
      [read("issues", at(0))]
    ])
    expect(earlier).toEqual([
      [
        { stream: "comments", ...restarted },
        { stream: "issues", ...restarted }
      ],
      [read("issues", at(0))]
    ])
    // Chosen again, it is read from its start, and not from where it was under the later time.
    expect(streamRows(bench)).toEqual(earlier[0])
    expect(reads(bench)).toEqual([read("comments", at(2)), read("issues", at(0))])
  })

  test("leaves a stream that was never read without a row", async () => {
    const { bench, peer, listed } = await servingChecked()

    await choose(peer, ["issues", "comments"], JUNE)
    await choose(peer, ["issues"], JANUARY)

    expect(rows(bench.db, "sync_stream")).toEqual([])
    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", ...NOT_READ, ...NOT_RUN }])
  })

  test.each(["paused", "error"] as const)(
    "stores what is chosen for an account whose status is %s, and brings a read forward only where the account does not rest",
    async (status) => {
      const { bench, peer, listed, told, wakes } = await servingChecked({ status })
      // Reads left over from before: one that waits, of a stream that is chosen again, and one of a stream that is not.
      enqueue(bench, { kind: "sync", key: `${OWN}:issues`, payload: { accountId: OWN, stream: "issues" }, delayMs: 60_000 })
      enqueue(bench, { kind: "sync", key: `${OWN}:comments`, payload: { accountId: OWN, stream: "comments" } })

      await choose(peer, ["issues"])

      expect(await listed(OWN)).toMatchObject({ status, configured: true, containers: ["issues"], streams: [{ stream: "issues" }] })
      // An account that rests is read no sooner for it; one marked as failing is read as a connected one is, at once.
      expect(reads(bench)).toEqual([read("issues", status === "paused" ? at(1) : at(0))])
      expect([await told(), wakes()]).toEqual([[[OWN]], 1])
    }
  )

  test("stores nothing of a choice whose reads it could not queue, and tells nobody of it", async () => {
    const { bench, peer, told, wakes } = await servingChecked()
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JUNE })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.configure failed inside the core"))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: false, streams: [] })
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("answers not_found, stores and queues nothing and tells nobody when the account is removed while its streams are asked for", async () => {
    const gate = gated()
    const { bench, tracker, peer, told, wakes } = await servingChecked({}, { entry: gate.entry })
    const asked = tracker.calls.length
    gate.hold()

    peer.sendJson(requestOf(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JUNE }))
    // Answered while the first call waits for its streams: that call was taken in before this one, and is at its wait.
    const meanwhile = await peer.request(2, "health", {})
    const waiting = tracker.calls.slice(asked)
    disconnectAccount(bench, OWN)
    const removed = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    gate.open()
    const refusal = await peer.nextJson()

    expect([meanwhile, waiting]).toEqual([successOf(2, HEALTH), []])
    expect(refusal).toEqual(errorOf(1, "not_found", NOT_THE_CORES))
    expect(tracker.calls.slice(asked)).toEqual([{ method: "streams" }])
    // The account is what the removal left of it: on its way out, and never set up to read anything.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(removed)
    expect(readAccount(bench.db, OWN)).toMatchObject({ status: "disconnected", config: NOTHING_CHOSEN })
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: false, streams: [] })
    expect([reads(bench), await told(), wakes()]).toEqual([[], [], 0])
  })

  test("two calls that overlap leave the reads of the one stored last, and no other", async () => {
    const gate = gated()
    const { bench, peer, listed, told } = await servingChecked({}, { entry: gate.entry })
    gate.hold()

    peer.sendJson(requestOf(1, "sources.configure", { accountId: OWN, containers: ["issues", "comments"], since: null }))
    peer.sendJson(requestOf(2, "sources.configure", { accountId: OWN, containers: ["issues"], since: null }))
    const meanwhile = await peer.request(3, "health", {})
    const held = [readAccountState(bench.db, OWN)?.configured, reads(bench)]
    gate.open()
    const answers = [await peer.nextJson(), await peer.nextJson()]

    expect([meanwhile, held]).toEqual([successOf(3, HEALTH), [false, []]])
    expect(answers).toEqual([successOf(1, {}), successOf(2, {})])
    expect(await listed(OWN)).toMatchObject({ containers: ["issues"], streams: [{ stream: "issues", ...NOT_READ, ...NOT_RUN }] })
    expect(reads(bench)).toEqual([read("issues", at(0))])
    expect(await told()).toEqual([[OWN], [OWN]])
  })

  test("a choice made while another waits for its streams is judged against what that one stored", async () => {
    const gate = gated()
    const { bench, peer } = await servingChecked({}, { entry: gate.entry })
    markRead(bench, "issues")
    gate.hold()

    peer.sendJson(requestOf(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JUNE }))
    peer.sendJson(requestOf(2, "sources.configure", { accountId: OWN, containers: ["issues"], since: JANUARY }))
    await peer.request(3, "health", {})
    bench.clock.advance(MINUTE)
    gate.open()
    const answers = [await peer.nextJson(), await peer.nextJson()]

    expect(answers).toEqual([successOf(1, {}), successOf(2, {})])
    // When the second call was made the account was not set up: by the time it stored, the first had set it up from June.
    expect(streamRows(bench)).toEqual([{ stream: "issues", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(1) }])
  })
})

describe.each(NAMING_AN_ACCOUNT)("%s", (method, params) => {
  test.each(UNOWNED)("answers not_found for %s, and changes and tells nothing", async (_kind, stored) => {
    const { bench, tracker, secrets, peer, told, wakes } = await serving()
    const accountId = stored(bench)
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]

    const refusal = await peer.request(1, method, params(accountId))

    expect(refusal).toEqual(errorOf(1, "not_found", NOT_THE_CORES))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([secrets.names(), bench.logger.records, await told()]).toEqual([[], [], []])
    // Nothing was built to ask its source, and the background work was left to rest.
    expect([tracker.builds, wakes()]).toEqual([[], 0])
  })
})
