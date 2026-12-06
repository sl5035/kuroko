import { JSON_RPC_SUCCESS_RESPONSE_SCHEMA, METHODS, type MethodResult } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { checkRequest } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { enqueue } from "../../src/ingest/jobs"
import { syncStream } from "../../src/ingest/sync"
import { KurokoError } from "../../src/platform/errors"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import { sourcesHandlers } from "../../src/server/sources"
import {
  insertAccount,
  insertManagedAccount,
  leaseJob,
  listStreams,
  markStreamError,
  markStreamOk,
  openJob,
  saveAccountConfig,
  saveCheckAnswer,
  saveCheckError,
  type AccountIdentity,
  type CheckAnswer,
  type SourceAccount
} from "../../src/store/index"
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
  type Bench
} from "../ingest/support"
import { greetedPeer, serveRpc, successOf } from "./support"

type Listed = MethodResult<"sources.list">["accounts"][number]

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

/** The sources method on a socket, over the bench's store and the secrets the test brings. */
async function listing(bench: Bench, secrets: Secrets = memorySecrets()) {
  const { socketPath, logger } = await serveRpc(sourcesHandlers({ ...bench, secrets }))
  const peer = await greetedPeer(socketPath)
  const list = (): Promise<unknown> => peer.request(1, "sources.list", {})
  /** The account of that id as the method lists it now. */
  async function listed(accountId: string): Promise<Listed | undefined> {
    const { result } = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await list())
    return METHODS["sources.list"].result.parse(result).accounts.find((account) => account.accountId === accountId)
  }
  return { logger, list, listed }
}

describe("sources.list", () => {
  test("lists an account that has read nothing yet, with no streams and nothing held", async () => {
    const { list } = await listing(openBench())

    expect(await list()).toEqual(successOf(1, { accounts: [{ ...WORK, ...NOTHING_HELD }] }))
  })

  test("lists no account when none is connected", async () => {
    const bench = openBench()
    bench.db.run("DELETE FROM source_account")

    expect(await (await listing(bench)).list()).toEqual(successOf(1, { accounts: [] }))
  })

  test("counts an account's events, every version of every object, its chunks and its failed items", async () => {
    const bench = openBench()
    const edited = message("m1", { text: "The rollout starts on Tuesday." }, { occurredAt: at(5) })
    append(bench, [message("m1"), edited, document("doc-1", { text: "# One\n\nFirst.\n\n# Two\n\nSecond.\n" })], {
      failures: [{ source: "slack", kind: "message", objectId: "m9", reason: "http_500" }]
    })
    await deriveQueued(bench)

    expect(await (await listing(bench)).list()).toMatchObject({ result: { accounts: [{ events: 3, chunks: 3, failures: 1 }] } })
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

    const { list, logger } = await listing(bench)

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

    expect(await (await listing(bench)).list()).toEqual(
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
    const { list } = await listing(bench)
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
    const { list, listed } = await listing(bench, secrets)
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
    const { listed } = await listing(bench, secrets)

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
    const { listed } = await listing(bench)

    expect(await listed(OWN)).toMatchObject({ events: 2, chunks: 3, failures: 1 })
    expect(await listed(ACCOUNT)).toMatchObject({ events: 0, chunks: 0, failures: 0 })
  })

  test("lists the streams an account is set to read, in their order, read yet or not, and none it reads no more", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    markStreamError(bench.db, { accountId: OWN, stream: "archive" }, { error: "forbidden", at: at(6) })
    const { listed } = await listing(bench)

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
    const { listed } = await listing(bench)

    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", lastOkAt: at(5), lastError: "rate_limited", ...NOT_RUN }])
  })

  test("says of a check that it is under way or due, and not of one that waits for a later time", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    const { listed } = await listing(bench)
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
    const { listed } = await listing(bench)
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
    const { listed } = await listing(bench)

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
    const { list } = await listing(bench, memorySecrets({ [`source.${OWN}.token`]: TOKEN }))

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
    const { list } = await listing(bench, memorySecrets({ [`source.${OWN}.token`]: TOKEN }))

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
    const { listed } = await listing(bench)

    expect([(await listed(OWN))?.status, (await listed(OTHER))?.status]).toEqual(["paused", "error"])
  })
})
