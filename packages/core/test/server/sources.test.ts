import { EVENTS, JSON_RPC_SUCCESS_RESPONSE_SCHEMA, JSON_RPC_VERSION, type MethodName, type MethodResult, METHODS } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { CONNECTORS } from "../../src/connectors/registry"
import { checkRequest } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { enqueue } from "../../src/ingest/jobs"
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
  type AccountIdentity,
  type CheckAnswer,
  type SourceAccount
} from "../../src/store/index"
import { createTestPlatform, ScriptedSource } from "../../src/testing/index"
import {
  ACCOUNT,
  append,
  at,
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
import { errorOf, greetedPeer, HEALTH, listeningPeer, requestOf, serveRpc, successOf } from "./support"

type Listed = MethodResult<"sources.list">["accounts"][number]

/** What a test may choose of the core whose sources methods it calls. */
interface Served {
  /** The secrets the core holds; none when omitted. */
  secrets: Secrets
  /** Whether the core serves the development methods; it does when omitted. */
  devMethods: boolean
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

const NOT_THE_CORES = "no account of that id is the core's to change"
const ANOTHER_HELD =
  "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"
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
async function serving(bench: Bench = openBench(), { secrets = memorySecrets(), devMethods = true }: Partial<Served> = {}) {
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  const dependencies: SourcesDependencies = {
    ...createTestPlatform({ clock: bench.clock, random: bench.random, logger: bench.logger, secrets }),
    db: bench.db,
    connectors: { ...CONNECTORS, fixture: tracker.entry },
    devMethods,
    wake: () => {}
  }
  const { socketPath, logger } = await serveRpc(sourcesHandlers(dependencies))
  const peer = await greetedPeer(socketPath)
  const listener = await listeningPeer(socketPath, ["sources.changed"])
  let looks = 0
  const list = (): Promise<unknown> => peer.request(1, "sources.list", {})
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
  return { bench, tracker, secrets, peer, logger, logs: [bench.logger, logger], list, listed, told }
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
  ["sources.setSecret", (accountId) => ({ accountId, slot: "token", value: TOKEN })]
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

describe.each(NAMING_AN_ACCOUNT)("%s", (method, params) => {
  test.each(UNOWNED)("answers not_found for %s, and changes and tells nothing", async (_kind, stored) => {
    const { bench, secrets, peer, told } = await serving()
    const accountId = stored(bench)
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]

    const refusal = await peer.request(1, method, params(accountId))

    expect(refusal).toEqual(errorOf(1, "not_found", NOT_THE_CORES))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([secrets.names(), bench.logger.records, await told()]).toEqual([[], [], []])
  })
})
