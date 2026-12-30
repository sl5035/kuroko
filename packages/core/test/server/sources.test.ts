import fs from "node:fs"
import path from "node:path"
import {
  type ErrorCode,
  EVENTS,
  JSON_RPC_SUCCESS_RESPONSE_SCHEMA,
  JSON_RPC_VERSION,
  type MethodName,
  type MethodResult,
  METHODS,
  SOURCE_SECRET_SLOTS
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { CheckResult } from "../../src/connectors/contract"
import { UnavailableError } from "../../src/connectors/errors"
import { CONNECTORS, type ConnectorEntry } from "../../src/connectors/registry"
import { syncRequest, sweepRequest, type Candidates } from "../../src/ingest/accounts"
import { calendarRequest } from "../../src/ingest/calendar"
import { checkHandlers, checkRequest } from "../../src/ingest/check"
import { disconnectAccount } from "../../src/ingest/disconnect"
import { DERIVE_JOB } from "../../src/ingest/derive"
import { createFirstReads, createPreparations, SETTLE_MS } from "../../src/ingest/firstReads"
import { drain, enqueue, type RunSummary } from "../../src/ingest/jobs"
import { syncStream } from "../../src/ingest/sync"
import { KurokoError } from "../../src/platform/errors"
import { memorySecrets, type Secrets } from "../../src/platform/secrets"
import type { CodeStanding } from "../../src/store/code"
import { sourcesHandlers, type SearchWork, type SourcesDependencies } from "../../src/server/sources"
import {
  endSweep,
  giveUpSweep,
  insertAccount,
  insertManagedAccount,
  leaseJob,
  listStreams,
  markStreamBlocked,
  markStreamError,
  markStreamOk,
  openJob,
  planSweep,
  readAccount,
  readAccountState,
  readSweep,
  replaceCalendarWindow,
  saveAccountConfig,
  saveCalendarRead,
  saveCheckAnswer,
  saveCheckError,
  saveCursor,
  saveFailure,
  saveLimit,
  setAccountPaused,
  writeChunk,
  type AccountIdentity,
  type CalendarRow,
  type CheckAnswer,
  type Db,
  type SourceAccount,
  type StreamRef
} from "../../src/store/index"
import { deleteJobs } from "../../src/store/jobs"
import { queueUnitForNotes } from "../../src/store/notes"
import { createTestPlatform, ScriptedSource } from "../../src/testing/index"
import { chunkOf } from "../index/support"
import {
  ACCOUNT,
  afterMs,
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
import { ownTempHome } from "../platform/support"
import { errorOf, greetedPeer, HEALTH, listeningPeer, type Peer, requestOf, serveRpc, SMALL_WORKSPACE, successOf } from "./support"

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
  reading: null,
  preparing: null,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [],
  candidate: null,
  code: []
}
const WORK = { accountId: ACCOUNT, source: "fixture", label: "A made-up workspace", status: "connected", ...UNMANAGED }
const NOTHING_HELD = { streams: [], events: 0, chunks: 0, failures: 0 }
// What a stream says of its reading while no run has touched it, and what the list says of its reads where no job reads it.
const NOT_READ = { lastOkAt: null, lastError: null }
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null, sweepHeld: null, sweepFailed: null, reading: null }
// And in an account the core runs, while the stream was never read to its end, nothing is queued, limited or set aside, and no
// sweep is held or was given up. A stream read through has no first read under way.
const NOT_QUEUED = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: 0, sweepHeld: null, sweepFailed: null, reading: null }
// The first read of a stream of an account that is read, while no batch of it has said how far it got: one never read through.
const UNTOLD = { fraction: null, leftMs: null }
const FIRST_READ = { ...NOT_READ, ...NOT_QUEUED, reading: UNTOLD }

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
  code: [],
  reading: null,
  preparing: null,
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
/** What a source says of a credential it refuses: it names nobody and offers nothing. */
const REFUSAL: CheckAnswer = { problem: "auth_failed", missing: [], containers: [], expiresAt: null }
/** What a check of a folder says: it may be read, and nobody is acted as. Its containers are the folder whole, or its parts. */
const FOLDER_CHECKED: CheckAnswer = { problem: null, missing: [], containers: [], expiresAt: null }
const FOLDER_WHOLE: CheckAnswer["containers"] = [{ id: ".", name: "notes", visibility: "private" }]
const FOLDER_PARTS: CheckAnswer["containers"] = [
  { id: "top", name: "notes", visibility: "private" },
  { id: "dir-7", name: "notes/minutes", visibility: "private" },
  { id: "dir-9", name: "notes/plans", visibility: "private" }
]
const JANUARY = "2026-01-01T00:00:00.000Z"
const JUNE = "2026-06-01T00:00:00.000Z"

const NOT_THE_CORES = "no account of that id is the core's to change"
const ANOTHER_HELD =
  "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"
const NOT_CHECKED = "the account's credential has not passed a check: check it first"
const NOT_SET_UP = "the account is not set up to read anything yet: choose what it reads first"
const RESTS = "the account is paused: resume it first"
const NO_SWEEP_WAITS = "no sweep of that stream and time waits to be confirmed: list the sources again"
const READ_ANOTHER_WAY =
  "the account reads its folder the other way, whole or in parts, and each way holds every file under ids of its own: remove the account and add the folder again"
// An event that says an account changed, as it travels to a connection that asked to hear of it.
const CHANGED_SCHEMA = z.strictObject({
  jsonrpc: z.literal(JSON_RPC_VERSION),
  method: z.literal("sources.changed"),
  params: EVENTS["sources.changed"].params
})

/**
 * The sources methods on a socket, over the bench's store, clock, random source and log, with a tracker in the fixture's place and
 * the test's secrets. `logs` are the bench's and the server's; `candidates` is how offered credentials stand, for `check`'s checks too.
 */
async function serving(bench: Bench = openBench(), served: Partial<Served> = {}) {
  const { secrets = memorySecrets(), devMethods = true, entry = (scripted) => scripted.entry } = served
  const tracker = new ScriptedSource({ source: "linear" })
  tracker.stream("issues")
  const candidates: Candidates = new Map()
  const firstReads = createFirstReads(bench)
  // No embedding model and no reading model unless a test sets one: nothing then waits for a vector or to be read.
  let work: SearchWork = { index: null, reads: false, embedHeld: null, readHeld: null }
  let woken = 0
  const wired: unknown[][] = []
  const copies: CodeStanding[] = []
  const dependencies: SourcesDependencies = {
    ...createTestPlatform({ clock: bench.clock, random: bench.random, logger: bench.logger, secrets }),
    db: bench.db,
    connectors: { ...CONNECTORS, fixture: entry(tracker) },
    settings: () => ({ "sources.endpoints": {} }),
    devMethods,
    candidates,
    wake: () => void (woken += 1),
    secretSet: (accountId) => void wired.push(["secretSet", accountId, held(secrets)]),
    credentialsMayHaveChanged: () => void wired.push(["credentialsMayHaveChanged", held(secrets)]),
    foldersMayHaveChanged: () => void wired.push(["foldersMayHaveChanged", held(secrets)]),
    code: { standings: (accountId) => copies.filter((copy) => copy.accountId === accountId) },
    readCode: (accountId) => void wired.push(["readCode", accountId, held(secrets)]),
    stopReads: (accountId) => void wired.push(["stopReads", accountId, held(secrets)]),
    firstReads,
    preparations: createPreparations(bench),
    searchWork: () => work,
    stopChecks: (accountId) => void wired.push(["stopChecks", accountId, held(secrets)]),
    releaseGrant: (account) => void wired.push(["releaseGrant", account.id, held(secrets)])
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
  /**
   * What the methods told the rest of the core beside waking it, since this was last asked and in order: each by its name,
   * with the account where it names one, and last the secrets the core held at that moment.
   */
  function wiring(): unknown[][] {
    return wired.splice(0)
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
  return {
    bench,
    tracker,
    secrets,
    candidates,
    firstReads,
    copies,
    peer,
    logger,
    logs: [bench.logger, logger],
    list,
    listed,
    told,
    wakes,
    wiring,
    check,
    /** Has the core make what a source brought searchable with these from now on. */
    workWith(next: Partial<SearchWork>): void {
      work = { ...work, ...next }
    }
  }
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
  methods.wiring()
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

/**
 * Holds a stream's sweep back `heldAt` milliseconds after the bench's start, as the sweep job holds one whose listing named 4
 * of the 25 items it judged: the next is due a day after it.
 */
function holdSweep(db: Db, ref: StreamRef, heldAt: number): void {
  planSweep(db, ref, { dueAt: afterMs(heldAt), at: afterMs(heldAt) })
  db.run("UPDATE sweep SET judged = 25, missing = 21 WHERE account_id = ? AND stream = ?", ref.accountId, ref.stream)
  endSweep(db, ref, { phase: "held", dueAt: afterMs(heldAt + 86_400_000), at: afterMs(heldAt) })
}

/** Every job the queue holds, by kind and key, with whether a runner holds it and from when it may run. */
function jobs({ db }: Bench): unknown[] {
  return db.all("SELECT kind, key, status, run_at AS runAt FROM job ORDER BY kind, key")
}

/** Sets what the core's own account reads, and fails the test unless the call is answered. */
async function choose(peer: Peer, containers: string[], since: string | null = null): Promise<void> {
  expect(await peer.request("choice", "sources.configure", { accountId: OWN, containers, since })).toEqual(successOf("choice", {}))
}

/** A folder of notes in the test's own temporary folder, as a folder on this Mac that an account reads. */
function notesFolder(): string {
  const folder = path.join(ownTempHome().home, "notes")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "plan.md"), "# Plan\n\nShip the folder reader.\n")
  return folder
}

/** The id of the account a call of sources.connect answered with. */
function connected(answer: unknown): string {
  return METHODS["sources.connect"].result.parse(JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(answer).result).accountId
}

/** The id of the offer a call of sources.replaceCredential answered with. */
function offered(answer: unknown): string {
  return METHODS["sources.replaceCredential"].result.parse(JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(answer).result).offerId
}

/** Every secret a core holds in memory, by the name it is held under. */
function held(secrets: Secrets): unknown[] {
  return secrets.names().map((name) => [name, secrets.get(name)])
}

/** Orders two listed accounts as a listing does those of one moment: by their ids. */
function byId(first: { accountId: string }, second: { accountId: string }): number {
  return first.accountId < second.accountId ? -1 : 1
}

// The four ways an account the core runs can stand, a check having named who it acts as in each: not set up, with a
// refusal or a passed check as its source's last answer, and set up, read or at rest.
const STANDINGS = ["refused", "passed", "connected", "paused"] as const
type Standing = (typeof STANDINGS)[number]

/** Stores for the core's own account what a check that passed stores: who it acts as, and what can be chosen. */
function storeChecked(db: Db): void {
  saveCheckAnswer(db, OWN, { at: at(1), identity: SCRIPTED, answer: OFFERED })
}

/** Stores that the core's own account was set to read the tracker's issues. */
function storeSetUp(db: Db): void {
  saveAccountConfig(db, OWN, { containers: ["issues"], since: null, options: {} }, ["issues"])
}

// How a test's name says each way of standing, and what brings the core's own account there by the store's functions.
const STANDS: Record<Standing, { as: string; stand(db: Db): void }> = {
  refused: {
    as: "not set up, its last answer a refusal",
    stand(db) {
      storeChecked(db)
      saveCheckAnswer(db, OWN, { at: at(2), identity: null, answer: REFUSAL })
    }
  },
  passed: { as: "not set up, its last check passed", stand: storeChecked },
  connected: {
    as: "set up and read",
    stand(db) {
      storeChecked(db)
      storeSetUp(db)
    }
  },
  paused: {
    as: "set up and at rest",
    stand(db) {
      storeChecked(db)
      storeSetUp(db)
      setAccountPaused(db, OWN, true)
    }
  }
}

// Every method that names an account, with a call an account the core runs would be answered for, and the words it answers
// `conflict` in where such an account stands in a way the method does not fit: everywhere else it is answered.
const NAMING_AN_ACCOUNT: [method: MethodName, params: (accountId: string) => unknown, conflicts: Partial<Record<Standing, string>>][] = [
  ["sources.setSecret", (accountId) => ({ accountId, slot: "token", value: TOKEN }), {}],
  ["sources.check", (accountId) => ({ accountId }), {}],
  ["sources.configure", (accountId) => ({ accountId, containers: [], since: null }), { refused: NOT_CHECKED }],
  ["sources.pause", (accountId) => ({ accountId }), { refused: NOT_SET_UP, passed: NOT_SET_UP }],
  ["sources.resume", (accountId) => ({ accountId }), { refused: NOT_SET_UP, passed: NOT_SET_UP }],
  ["sources.syncNow", (accountId) => ({ accountId }), { refused: NOT_SET_UP, passed: NOT_SET_UP, paused: RESTS }],
  ["sources.sweepNow", (accountId) => ({ accountId }), { refused: NOT_SET_UP, passed: NOT_SET_UP, paused: RESTS }],
  // No way of standing holds a sweep back, so even an account that is read has none to confirm.
  [
    "sources.confirmSweep",
    (accountId) => ({ accountId, stream: "issues", at: afterMs(0) }),
    { refused: NOT_SET_UP, passed: NOT_SET_UP, connected: NO_SWEEP_WAITS, paused: RESTS }
  ],
  ["sources.remove", (accountId) => ({ accountId }), {}],
  ["sources.replaceCredential", (accountId) => ({ accountId, secrets: { token: OTHER_TOKEN } }), {}]
]
// What each method that is answered tells the rest of the core beside waking it, in order; a method that is not here tells it nothing.
const TOLD_BY: Partial<Record<MethodName, string[]>> = {
  "sources.setSecret": ["secretSet"],
  "sources.configure": ["stopReads", "foldersMayHaveChanged"],
  "sources.pause": ["stopReads", "foldersMayHaveChanged"],
  "sources.resume": ["foldersMayHaveChanged"],
  "sources.syncNow": ["readCode"],
  "sources.remove": ["stopReads", "stopChecks", "releaseGrant", "foldersMayHaveChanged", "credentialsMayHaveChanged"],
  "sources.replaceCredential": ["credentialsMayHaveChanged", "stopReads"]
}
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
              { stream: "issues", ...FIRST_READ },
              { stream: "comments", ...FIRST_READ }
            ],
            reading: UNTOLD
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
      { stream: "issues", lastOkAt: at(5), lastError: null, ...NOT_QUEUED, lagMs: 0 },
      { stream: "comments", ...FIRST_READ }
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

    expect((await listed(OWN))?.streams).toEqual([
      { stream: "issues", lastOkAt: at(5), lastError: "rate_limited", ...NOT_QUEUED, lagMs: 0 }
    ])
  })

  test("the lag is null until a stream was read to its window's end, 0 at that moment and 60,000 ms a minute later", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    const { listed } = await serving(bench)
    const lag = async (): Promise<unknown> => (await listed(OWN))?.streams.map(({ lagMs }) => lagMs)
    const unread = await lag()
    // As a run leaves a stream that has more to read: a batch is stored, and the window's end is still to come.
    saveCursor(bench.db, { accountId: OWN, stream: "issues" }, { cursor: { line: 2 }, windowEnd: at(0), at: at(0) })
    const begun = await lag()

    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(0), at: at(0) })
    const atItsEnd = await lag()
    bench.clock.advance(59_999)
    const nearly = await lag()
    bench.clock.advance(1)

    expect([unread, begun]).toEqual([[null], [null]])
    expect([atItsEnd, nearly, await lag()]).toEqual([[0], [59_999], [60_000]])
  })

  test("lists no lag, and not less than none, for a stream read to its end at a time the clock has not come to", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    // As after the Mac's clock was set back. The protocol takes no lag below nothing: the core would refuse its own list for one.
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(5), at: at(5) })
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", lastOkAt: at(5), lastError: null, ...NOT_QUEUED, lagMs: 0 }])
  })

  test("the next run is the queued read's time, a past one for a read that is due, and null with none queued", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments", "docs"])
    const { listed } = await serving(bench)
    const nextRuns = async (): Promise<unknown> => (await listed(OWN))?.streams.map(({ nextRunAt }) => nextRunAt)
    const unqueued = await nextRuns()

    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })
    enqueue(bench, syncRequest(OWN, "comments"))
    const queued = await nextRuns()
    bench.clock.advance(90_000)
    const due = await nextRuns()
    const job = openJob(bench.db, "sync", `${OWN}:comments`)
    const held = job !== undefined && leaseJob(bench.db, job.id, { until: afterMs(390_000), at: afterMs(90_000) })

    expect(unqueued).toEqual([null, null, null])
    expect(queued).toEqual([afterMs(60_000), at(0), null])
    // The time is the job's own, whatever the clock reads: one that has come says that the read is due.
    expect(due).toEqual(queued)
    // Or under way: a runner that takes the job leaves its time as it was.
    expect([held, await nextRuns()]).toEqual([true, queued])
  })

  test("limited until is the account's for each of its streams, 1 ms before the time, and null at the time", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(0), at: at(0) })
    // Two budgets of the account ran out, whichever stream met each: no stream of it is asked anything until the later time.
    saveLimit(bench.db, { accountId: OWN, resource: "search", until: afterMs(30_000), at: at(0) })
    saveLimit(bench.db, { accountId: OWN, resource: "requests", until: afterMs(60_000), at: at(0) })
    const { listed } = await serving(bench)
    const limits = async (): Promise<unknown> => (await listed(OWN))?.streams.map(({ limitedUntil }) => limitedUntil)
    const atOnce = await limits()

    bench.clock.advance(59_999)
    const nearly = await limits()
    bench.clock.advance(1)

    expect([atOnce, nearly]).toEqual([
      [afterMs(60_000), afterMs(60_000)],
      [afterMs(60_000), afterMs(60_000)]
    ])
    expect(await limits()).toEqual([null, null])
  })

  test("lists how far each stream's first read has got and its time left, and the account's reads as one", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments", "docs"])
    markStreamOk(bench.db, { accountId: OWN, stream: "docs" }, { windowEnd: at(4), at: at(5) })
    const { listed, firstReads } = await serving(bench)
    const [issues, comments] = [
      { accountId: OWN, stream: "issues" },
      { accountId: OWN, stream: "comments" }
    ]
    firstReads.read(issues, { done: 100, total: 1_000 })
    bench.clock.advance(30_000)
    firstReads.read(issues, { done: 400, total: 1_000 })
    const untoldOfOne = await listed(OWN)
    firstReads.read(comments, { done: 0, total: 500 })
    bench.clock.advance(30_000)
    firstReads.read(comments, { done: 250, total: 500 })

    const both = await listed(OWN)

    // 300 of the issues' 1,000 went in 30,000 ms. The comments have told nothing yet, so neither the account's share nor its time left is known.
    expect(untoldOfOne?.streams.map(({ stream, reading }) => [stream, reading])).toEqual([
      ["issues", { fraction: 0.4, leftMs: 60_000 }],
      ["comments", UNTOLD],
      ["docs", null]
    ])
    expect(untoldOfOne?.reading).toEqual(UNTOLD)
    // The issues' 600 left take 120,000 ms at their pace over 60,000 ms, the comments' 250 left 30,000 ms: the account takes the longer.
    expect(both?.streams.map(({ reading }) => reading)).toEqual([
      { fraction: 0.4, leftMs: 120_000 },
      { fraction: 0.5, leftMs: 30_000 },
      null
    ])
    expect(both?.reading).toEqual({ fraction: 650 / 1_500, leftMs: 120_000 })
  })

  test("lists no first read under way for a stream that halted, nor of an account that is paused", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments"])
    const { listed, firstReads } = await serving(bench)
    firstReads.read({ accountId: OWN, stream: "comments" }, { done: 1, total: 4 })
    firstReads.halted({ accountId: OWN, stream: "issues" })
    const halted = await listed(OWN)
    setAccountPaused(bench.db, OWN, true)

    const paused = await listed(OWN)

    expect(halted?.streams.map(({ reading }) => reading)).toEqual([null, { fraction: 0.25, leftMs: null }])
    expect(halted?.reading).toEqual({ fraction: 0.25, leftMs: null })
    expect([paused?.streams.map(({ reading }) => reading), paused?.reading]).toEqual([[null, null], null])
  })

  test("lists the read of a stream read through before as under way again where a batch said how far it got, as after it is read anew", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    const { listed, firstReads } = await serving(bench)
    const before = await listed(OWN)

    firstReads.read({ accountId: OWN, stream: "issues" }, { done: 3, total: 4 })

    expect(before?.reading).toBeNull()
    expect((await listed(OWN))?.reading).toEqual({ fraction: 0.75, leftMs: null })
  })

  test("lists the work that makes a first read searchable once the read is over, with its time left, until nothing waits", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    const { listed } = await serving(bench)
    const units = ["issue:1", "issue:2", "issue:3", "issue:4"].map((unitKey) => JSON.stringify([OWN, "fixture", unitKey]))
    for (const key of units) enqueue(bench, { kind: DERIVE_JOB, key, payload: {} })
    const whileReading = await listed(OWN)
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    const atTheEnd = await listed(OWN)
    for (const key of units.slice(0, 2)) deleteJobs(bench.db, DERIVE_JOB, key)
    const halfway = await listed(OWN)
    bench.clock.advance(SETTLE_MS)
    const settled = await listed(OWN)
    for (const key of units.slice(2)) deleteJobs(bench.db, DERIVE_JOB, key)

    const done = await listed(OWN)

    expect([whileReading?.reading, whileReading?.preparing]).toEqual([UNTOLD, null])
    expect([atTheEnd, halfway].map((account) => account?.preparing)).toEqual([
      { fraction: 0, leftMs: null, held: null },
      { fraction: 0.5, leftMs: null, held: null }
    ])
    // 2 of the 4 went before the time was counted from, and none in the 30,000 ms since: the 2 left take as long again.
    expect(settled?.preparing).toEqual({ fraction: 0.5, leftMs: 30_000, held: null })
    expect([done?.reading, done?.preparing]).toEqual([null, null])
  })

  test("lists why the work that makes a first read searchable waits, and then no time left", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    markStreamOk(bench.db, { accountId: OWN, stream: "issues" }, { windowEnd: at(4), at: at(5) })
    const chunk = chunkOf("the rollout starts on monday", { accountId: OWN })
    writeChunk(bench.db, chunk)
    queueUnitForNotes(bench.db, chunk, { dueAt: at(5), meetingDueAt: at(6) }, { loadedWorkspaces: false }, "find-2")
    const { listed, workWith } = await serving(bench)
    workWith({ reads: true, readHeld: "meeting" })
    const inMeeting = await listed(OWN)
    workWith({ readHeld: "over_cap", embedHeld: "unpriced_model" })
    const capped = await listed(OWN)
    workWith({ readHeld: null })
    const going = await listed(OWN)
    workWith({ reads: false })

    // With no model to read it, the chunk waits for nothing.
    const unread = await listed(OWN)

    // The embedding's hold is not said: no vector waits.
    expect([inMeeting, capped, going, unread].map((account) => account?.preparing)).toEqual([
      { fraction: 0, leftMs: null, held: "meeting" },
      { fraction: 0, leftMs: null, held: "over_cap" },
      { fraction: 0, leftMs: null, held: null },
      null
    ])
  })

  test("another account's limit is not shown", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    for (const id of [OWN, OTHER]) saveAccountConfig(bench.db, id, { containers: ["team-quoll"], since: null, options: {} }, ["issues"])
    saveLimit(bench.db, { accountId: OTHER, resource: null, until: afterMs(60_000), at: at(0) })
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", ...FIRST_READ }])
    expect((await listed(OTHER))?.streams).toEqual([{ stream: "issues", ...FIRST_READ, limitedUntil: afterMs(60_000) }])
  })

  test("set aside counts the items a next try is planned for, and is 0 with none", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments"])
    const failed = (objectId: string, nextAt: string | null): void =>
      saveFailure(
        bench.db,
        { accountId: OWN, stream: "issues", source: "linear", kind: "issue", objectId },
        { reason: "unreadable_item", attempts: 1, at: at(0), nextAt }
      )
    failed("issue-1", at(5))
    failed("issue-2", at(60))
    // Read at every run still, or given up: no time is planned for its next try, so it is not set aside.
    failed("issue-3", null)
    const { listed } = await serving(bench)

    const account = await listed(OWN)
    expect(account?.streams.map(({ stream, setAside }) => [stream, setAside])).toEqual([
      ["issues", 2],
      ["comments", 0]
    ])
    // The account's count of failed items is of all three.
    expect(account?.failures).toBe(3)
  })

  test("an account the core does not run shows null for all four", async () => {
    const bench = openBench()
    markStreamOk(bench.db, { accountId: ACCOUNT, stream: "docs" }, { windowEnd: at(0), at: at(0) })
    // What gives each of the four a value where the core runs the account: a queued read, a limit, and an item with a next try.
    enqueue(bench, syncRequest(ACCOUNT, "docs"))
    saveLimit(bench.db, { accountId: ACCOUNT, resource: null, until: afterMs(60_000), at: at(0) })
    saveFailure(
      bench.db,
      { accountId: ACCOUNT, stream: "docs", source: "notion", kind: "document", objectId: "doc-1" },
      { reason: "unreadable_item", attempts: 1, at: at(0), nextAt: at(5) }
    )
    bench.clock.advance(30_000)
    const { listed } = await serving(bench)

    expect((await listed(ACCOUNT))?.streams).toEqual([{ stream: "docs", lastOkAt: at(0), lastError: null, ...NOT_RUN }])
  })

  test("a stream lists the sweep that is held for it and the last one given up, and null otherwise", async () => {
    const bench = openBench()
    const of = (stream: string): StreamRef => ({ accountId: OWN, stream })
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    saveAccountConfig(bench.db, OWN, { containers: ["team-quoll"], since: null, options: {} }, ["issues", "comments", "docs", "archive"])
    holdSweep(bench.db, of("issues"), 300_000)
    planSweep(bench.db, of("comments"), { dueAt: at(0), at: at(0) })
    giveUpSweep(bench.db, of("comments"), { error: "stream_gone", dueAt: afterMs(360_000 + 86_400_000), at: at(6) })
    planSweep(bench.db, of("docs"), { dueAt: at(0), at: at(0) })
    const { listed } = await serving(bench)

    expect((await listed(OWN))?.streams).toEqual([
      { stream: "issues", ...FIRST_READ, sweepHeld: { at: at(5), missing: 21, of: 25 } },
      { stream: "comments", ...FIRST_READ, sweepFailed: { at: at(6), error: "stream_gone" } },
      // A sweep that waits for its day, and a stream no sweep was planned for yet.
      { stream: "docs", ...FIRST_READ },
      { stream: "archive", ...FIRST_READ }
    ])
  })

  test("a stream of an account the core does not run lists both as null, whatever its sweep's row holds", async () => {
    const bench = openBench()
    const docs: StreamRef = { accountId: ACCOUNT, stream: "docs" }
    markStreamOk(bench.db, docs, { windowEnd: at(0), at: at(0) })
    holdSweep(bench.db, docs, 0)
    giveUpSweep(bench.db, docs, { error: "stream_gone", dueAt: afterMs(60_000 + 86_400_000), at: at(1) })
    const { listed } = await serving(bench)

    expect((await listed(ACCOUNT))?.streams).toEqual([{ stream: "docs", lastOkAt: at(0), lastError: null, ...NOT_RUN }])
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

  test("lists how the credential last offered for an account stands, under its offer's id, and none for one it does not run", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    const { candidates, listed } = await serving(bench)
    const offers = async (): Promise<unknown> => [
      (await listed(OWN))?.candidate,
      (await listed(OTHER))?.candidate,
      (await listed(ACCOUNT))?.candidate
    ]
    const checking = { offerId: "01JE0FFER0000000000000000A", state: "checking", problem: null } as const
    const refused = { offerId: "01JE0FFER0000000000000000B", state: "refused", problem: "other_identity" } as const
    const unoffered = await offers()

    candidates.set(OWN, checking)
    // No method takes an offer for an account the core does not run: one held under its id all the same is not shown as its own.
    candidates.set(ACCOUNT, checking)
    const offered = await offers()
    candidates.set(OWN, { ...checking, state: "accepted" })
    candidates.set(OTHER, refused)

    expect(unoffered).toEqual([null, null, null])
    expect(offered).toEqual([checking, null, null])
    expect(await offers()).toEqual([{ ...checking, state: "accepted" }, refused, null])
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

  // A folder is no source for development: it connects on a core that serves no development methods, as the installed app's.
  test("connects a folder with no secret, and lists it with no slot", async () => {
    const { bench, secrets, peer, listed, told } = await serving(openBench(), { devMethods: false })
    const folder = notesFolder()
    bench.clock.advance(MINUTE)

    const answer = await peer.request(1, "sources.connect", { source: "localfs", label: "Notes", options: { path: folder } })

    const accountId = connected(answer)
    expect(readAccount(bench.db, accountId)).toEqual({
      id: accountId,
      source: "localfs",
      label: "Notes",
      config: { containers: [], since: null, options: { path: folder } },
      status: "connected",
      createdAt: at(1)
    })
    expect(await listed(accountId)).toEqual({ ...AS_CONNECTED, accountId, source: "localfs", label: "Notes", secrets: [] })
    expect(await told()).toEqual([[accountId]])
    expect([secrets.names(), rows(bench.db, "job")]).toEqual([[], []])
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

  test("says that a secret was set once the core holds it, and of another in its place, but not of the one a slot holds already", async () => {
    const { peer, wiring } = await servingOwn()

    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    const first = wiring()
    await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    const again = wiring()
    await peer.request(3, "sources.setSecret", { accountId: OWN, slot: "token", value: OTHER_TOKEN })

    // Said with the value in the core's hands: whoever hears it goes by what is held.
    expect(first).toEqual([["secretSet", OWN, [[`source.${OWN}.token`, TOKEN]]]])
    expect(again).toEqual([])
    expect(wiring()).toEqual([["secretSet", OWN, [[`source.${OWN}.token`, OTHER_TOKEN]]]])
  })

  test("wakes the background work for a secret it stores, since what waited for it is asked for then, and not for the one a slot holds", async () => {
    const { peer, wakes } = await servingOwn()

    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    const stored = wakes()
    await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })

    expect([stored, wakes()]).toEqual([1, 0])
  })

  test("says nothing of a secret it refuses", async () => {
    const { bench, peer, wiring, wakes } = await servingOwn()
    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: { ...LACKING, problem: null } })
    wiring()
    wakes()

    const refusal = await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "token", value: OTHER_TOKEN })

    expect(refusal).toEqual(errorOf(2, "conflict", ANOTHER_HELD))
    expect([wiring(), wakes()]).toEqual([[], 0])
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

  // The slots are each source's own: a source that keeps none, then Linear and the fixture, each handed the other's slot.
  test.each([
    ["meeting", "token"],
    ["linear", "token"],
    ["fixture", "apiKey"]
  ])("refuses for an account of %s the slot %s, which its source does not keep", async (source, slot) => {
    const { bench, secrets, peer, logs, told, wiring } = await servingOwn({ source })

    const refusal = await peer.request(1, "sources.setSecret", { accountId: OWN, slot, value: TOKEN })

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "sources.setSecret params are invalid: slot: the account's source keeps no secret there")
    )
    expect([secrets.names(), bench.logger.records, await told(), wiring()]).toEqual([[], [], [], []])
    for (const log of logs) log.assertNoContent(["quoll"])
  })

  test("takes no secret for a folder", async () => {
    const config = { containers: [], since: null, options: { path: "/made-up/notes" } }
    const { bench, secrets, peer, logs, told, wiring } = await servingOwn({ source: "localfs", label: "Notes", config })

    const refusals = [
      await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "token", value: TOKEN }),
      await peer.request(2, "sources.setSecret", { accountId: OWN, slot: "apiKey", value: TOKEN })
    ]

    const words = "sources.setSecret params are invalid: slot: the account's source keeps no secret there"
    expect(refusals).toEqual([errorOf(1, "invalid_params", words), errorOf(2, "invalid_params", words)])
    expect([secrets.names(), bench.logger.records, await told(), wiring()]).toEqual([[], [], [], []])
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
  const REFUSED: CheckResult = { ...REFUSAL, identity: null }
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
        { stream: "issues", ...FIRST_READ, nextRunAt: at(1) },
        { stream: "comments", ...FIRST_READ, nextRunAt: at(1) }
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

  test("calls off what reads the account once a choice is stored, the first as any later one", async () => {
    const { peer, wiring } = await servingChecked()

    await choose(peer, ["issues", "comments"], JUNE)
    const first = wiring()
    await choose(peer, ["issues"], JANUARY)

    // A read that is under way read by what was chosen before. Nothing reads an account that was not set up, and its choice says the same.
    // The account may be a folder's, which is watched only while it is read.
    const calledOff = [
      ["stopReads", OWN, [[`source.${OWN}.token`, TOKEN]]],
      ["foldersMayHaveChanged", [[`source.${OWN}.token`, TOKEN]]]
    ]
    expect([first, wiring()]).toEqual([calledOff, calledOff])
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

  test("refuses a since that has the form of a time and is none, as the 30th of February, and stores and queues nothing", async () => {
    const { bench, tracker, peer, told, wakes } = await servingChecked()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...tracker.builds]]
    const chosen = { accountId: OWN, containers: ["issues"], since: "2026-02-30T00:00:00.000Z" }

    const refusal = await peer.request(1, "sources.configure", chosen)

    expect(refusal).toEqual(
      errorOf(1, "invalid_params", "sources.configure params are invalid: since: custom", {
        details: { issues: [{ path: ["since"], code: "custom" }] }
      })
    )
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), tracker.builds]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("refuses to set up a folder with a since, and stores and queues nothing", async () => {
    const { bench, peer, check, told, wakes, wiring } = await serving()
    const accountId = connected(await peer.request(1, "sources.connect", { source: "localfs", options: { path: notesFolder() } }))
    await peer.request(2, "sources.check", { accountId })
    await check()
    await told()
    wakes()
    wiring()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), readAccountState(bench.db, accountId)]

    const refusal = await peer.request(3, "sources.configure", { accountId, containers: ["."], since: JANUARY })
    const after = [rows(bench.db, "source_account"), rows(bench.db, "job"), readAccountState(bench.db, accountId)]
    const done = [wiring(), wakes(), await told()]
    const setUp = await peer.request(4, "sources.configure", { accountId, containers: ["."], since: null })

    // The check walked the folder: it offers the folder whole, under its own name, and names nobody.
    expect(before[2]).toMatchObject({
      identity: null,
      check: { answer: { problem: null, missing: [], containers: [{ id: ".", name: "notes", visibility: "private" }], expiresAt: null } }
    })
    // An earlier since clears a stream's cursor, and a folder's cursor holds the ids of the files that were moved or saved anew.
    expect(refusal).toEqual(errorOf(3, "invalid_params", "a folder is read whole: its since must be null"))
    expect(after).toEqual(before)
    expect(done).toEqual([[], 0, []])
    // Read whole, it is set up.
    expect(setUp).toEqual(successOf(4, {}))
    expect(readAccountState(bench.db, accountId)).toMatchObject({ configured: true, streams: ["."] })
    expect(await told()).toEqual([[accountId]])
  })

  test("refuses to read in parts a folder that was read whole, also once it was set to read nothing, and stores and queues nothing", async () => {
    const { bench, peer, check, told, wakes, wiring } = await serving()
    const accountId = connected(await peer.request(1, "sources.connect", { source: "localfs", options: { path: notesFolder() } }))
    await peer.request(2, "sources.check", { accountId })
    await check()
    const configure = (id: number, containers: string[]): Promise<unknown> =>
      peer.request(id, "sources.configure", { accountId, containers, since: null })
    const whole = await configure(3, ["."])
    // A run read the folder whole. Then it grew past the walk's limits, and a check offered its parts.
    markStreamOk(bench.db, { accountId, stream: "." }, { windowEnd: at(4), at: at(5) })
    saveCheckAnswer(bench.db, accountId, { at: at(6), identity: null, answer: { ...FOLDER_CHECKED, containers: FOLDER_PARTS } })
    await told()
    wakes()
    wiring()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), rows(bench.db, "sync_stream")]

    const parts = await configure(7, ["top", "dir-7"])
    const after = [rows(bench.db, "source_account"), rows(bench.db, "job"), rows(bench.db, "sync_stream")]
    const done = [wiring(), wakes(), await told()]
    const nothing = await configure(8, [])
    const partsAfterNothing = await configure(9, ["dir-7"])

    expect([whole, nothing]).toEqual([successOf(3, {}), successOf(8, {})])
    // Its parts would read every file again under other ids, and what the whole folder's stream read would stay for good.
    expect(parts).toEqual(errorOf(7, "conflict", READ_ANOTHER_WAY))
    expect(after).toEqual(before)
    expect(done).toEqual([[], 0, []])
    // Set to read nothing, the account still holds what the whole folder's stream read.
    expect(partsAfterNothing).toEqual(errorOf(9, "conflict", READ_ANOTHER_WAY))
    expect(readAccountState(bench.db, accountId)).toMatchObject({ configured: true, streams: [] })
  })

  test("refuses to read whole a folder that was set to read in parts, and takes other parts of it", async () => {
    const { bench, peer } = await serving()
    const accountId = connected(await peer.request(1, "sources.connect", { source: "localfs", options: { path: notesFolder() } }))
    const configure = (id: number, containers: string[]): Promise<unknown> =>
      peer.request(id, "sources.configure", { accountId, containers, since: null })
    // The first check found the folder past the walk's limits, and the next one found it small enough to read whole.
    saveCheckAnswer(bench.db, accountId, { at: at(1), identity: null, answer: { ...FOLDER_CHECKED, containers: FOLDER_PARTS } })
    const chosen = [await configure(2, ["dir-7"]), await configure(3, ["top", "dir-7", "dir-9"]), await configure(4, ["dir-9"])]
    saveCheckAnswer(bench.db, accountId, { at: at(2), identity: null, answer: { ...FOLDER_CHECKED, containers: FOLDER_WHOLE } })

    const whole = await configure(5, ["."])

    expect(chosen).toEqual([successOf(2, {}), successOf(3, {}), successOf(4, {})])
    expect(whole).toEqual(errorOf(5, "conflict", READ_ANOTHER_WAY))
    expect(readAccountState(bench.db, accountId)).toMatchObject({ configured: true, streams: ["dir-9"] })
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
    expect(await listed(OWN)).toMatchObject({
      containers: ["issues"],
      streams: [{ stream: "issues", ...FIRST_READ, nextRunAt: at(0) }],
      events: 1
    })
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

  // Left where it was, the stream would go on from its cursor once the account resumes, and never read what lies before.
  test("a since that moves earlier while the account rests has its streams read again from their start, and queues nothing", async () => {
    const { bench, peer } = await servingChecked()
    await choose(peer, ["issues"], JUNE)
    markRead(bench, "issues")
    await peer.request(1, "sources.pause", { accountId: OWN })
    const before = streamRows(bench)
    bench.clock.advance(10 * MINUTE)

    await choose(peer, ["issues"], JANUARY)

    expect(before).toEqual([{ stream: "issues", ...READ }])
    expect(streamRows(bench)).toEqual([{ stream: "issues", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(10) }])
    expect(reads(bench)).toEqual([])
  })

  // A source that never reads further back than its reach keeps its cursors, which may hold what its deletions are found by.
  test("a since that moves earlier restarts nothing of a source that reads no further back than the time it moves from", async () => {
    const reachMs = 7_776_000_000
    const { bench, peer } = await servingChecked({}, { entry: (tracker) => ({ ...tracker.entry, historyMs: reachMs }) })
    bench.clock.advance(10 * MINUTE)
    const reach = new Date(bench.clock.now() - reachMs).toISOString()
    const inside = new Date(bench.clock.now() - reachMs + 1).toISOString()
    await choose(peer, ["issues", "comments"], reach)
    markRead(bench, "issues", "comments")

    await choose(peer, ["issues", "comments"], JANUARY)
    const fromTheReach = streamRows(bench)
    await choose(peer, ["issues", "comments"], inside)
    await choose(peer, ["issues", "comments"], null)

    expect(fromTheReach).toEqual([
      { stream: "comments", ...READ },
      { stream: "issues", ...READ }
    ])
    // A millisecond inside the reach, the time kept the source from something it reads: its streams are read again from their start.
    expect(streamRows(bench)).toEqual([
      { stream: "comments", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(10) },
      { stream: "issues", ...READ, cursorJson: null, reconcile: 1, updatedAt: at(10) }
    ])
  })

  test("leaves a stream that was never read without a row", async () => {
    const { bench, peer, listed } = await servingChecked()

    await choose(peer, ["issues", "comments"], JUNE)
    await choose(peer, ["issues"], JANUARY)

    expect(rows(bench.db, "sync_stream")).toEqual([])
    expect((await listed(OWN))?.streams).toEqual([{ stream: "issues", ...FIRST_READ, nextRunAt: at(0) }])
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
    const { bench, peer, told, wakes, wiring } = await servingChecked()
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JUNE })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.configure failed inside the core"))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: false, streams: [] })
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
  })

  // Another container from an earlier time has the method make each of its four writes: a row refuses one of them, and
  // its call would be answered were that write not made.
  test.each([
    ["the account cannot be written", "UPDATE ON source_account"],
    ["the read of what is chosen no more cannot be taken away", "DELETE ON job"],
    ["the stream that was read cannot be set to be read from its start", "UPDATE ON sync_stream"],
    ["the read of what is chosen cannot be queued", "INSERT ON job"]
  ])("leaves the choice before it as it stood, its reads and its streams too, when %s", async (_what, write) => {
    const { bench, peer, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["comments"], JUNE)
    markRead(bench, "comments")
    bench.db.exec(`CREATE TRIGGER refuse BEFORE ${write} BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`)
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), rows(bench.db, "sync_stream")]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JANUARY })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.configure failed inside the core"))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), rows(bench.db, "sync_stream")]).toEqual(before)
    // A read that is under way goes on by the choice that still stands: nothing calls it off.
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
  })

  test("answers not_found, stores and queues nothing and tells nobody when the account is removed while its streams are asked for", async () => {
    const gate = gated()
    const { bench, tracker, peer, told, wakes } = await servingChecked({}, { entry: gate.entry })
    const asked = tracker.calls.length
    gate.hold()

    peer.sendJson(requestOf(1, "sources.configure", { accountId: OWN, containers: ["issues"], since: JUNE }))
    // Answered while the first call waits for its streams: that call was taken in before this one, and is at its wait.
    const meanwhile = await peer.request(2, "sources.remove", { accountId: OWN })
    const waiting = tracker.calls.slice(asked)
    const removed = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    gate.open()
    const refusal = await peer.nextJson()

    expect([meanwhile, waiting]).toEqual([successOf(2, {}), []])
    expect(refusal).toEqual(errorOf(1, "not_found", NOT_THE_CORES))
    expect(tracker.calls.slice(asked)).toEqual([{ method: "streams" }])
    // The account is what the removal left of it: on its way out, and never set up to read anything.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(removed)
    expect(readAccount(bench.db, OWN)).toMatchObject({ status: "disconnected", config: NOTHING_CHOSEN })
    expect(readAccountState(bench.db, OWN)).toMatchObject({ configured: false, streams: [] })
    // The one event is the removal's, and so is the one waking.
    expect([reads(bench), await told(), wakes()]).toEqual([[], [[OWN]], 1])
  })

  test("stores the choice and queues nothing when the account is paused while its streams are asked for", async () => {
    const gate = gated()
    const { bench, peer, listed } = await servingChecked({}, { entry: gate.entry })
    await choose(peer, ["issues"])
    gate.hold()

    peer.sendJson(requestOf(1, "sources.configure", { accountId: OWN, containers: ["issues", "comments"], since: null }))
    // Answered while the first call waits for its streams: when that call was made, the account was read.
    const paused = await peer.request(2, "sources.pause", { accountId: OWN })
    const resting = reads(bench)
    gate.open()
    const answer = await peer.nextJson()

    expect([paused, resting, answer]).toEqual([successOf(2, {}), [], successOf(1, {})])
    expect(await listed(OWN)).toMatchObject({ status: "paused", configured: true, containers: ["issues", "comments"] })
    // No read, re-read or sweep of either stream: a paused account has nothing queued.
    expect(jobs(bench)).toEqual([])
  })

  test("queues a read of each stream chosen when the account is resumed while its streams are asked for", async () => {
    const gate = gated()
    const { bench, peer, listed } = await servingChecked({}, { entry: gate.entry })
    await choose(peer, ["issues"])
    await peer.request(1, "sources.pause", { accountId: OWN })
    gate.hold()

    peer.sendJson(requestOf(2, "sources.configure", { accountId: OWN, containers: ["issues", "comments"], since: null }))
    // Answered while the first call waits for its streams: when that call was made, the account was at rest.
    const resumed = await peer.request(3, "sources.resume", { accountId: OWN })
    const meanwhile = reads(bench)
    bench.clock.advance(MINUTE)
    gate.open()
    const answer = await peer.nextJson()

    expect([resumed, answer]).toEqual([successOf(3, {}), successOf(2, {})])
    expect(await listed(OWN)).toMatchObject({ status: "connected", configured: true, containers: ["issues", "comments"] })
    // The resume queued the read of what was chosen before it, and the call that waited the read of what it added.
    expect(meanwhile).toEqual([read("issues", at(0))])
    expect(reads(bench)).toEqual([read("comments", at(1)), read("issues", at(0))])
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
    expect(await listed(OWN)).toMatchObject({
      containers: ["issues"],
      streams: [{ stream: "issues", ...FIRST_READ, nextRunAt: at(0) }]
    })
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

describe("sources.pause and sources.resume", () => {
  test("a pause takes the account's queued reads away, and a resume queues them again", async () => {
    const { bench, peer, listed, told, wakes } = await servingChecked()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    await choose(peer, ["issues", "comments"])
    // What a pause leaves: the account's check, which a pause does not stop, and what is another account's.
    enqueue(bench, checkRequest(OWN))
    enqueue(bench, syncRequest(OTHER, "issues"))
    const itsCheck = { kind: "check", key: OWN, status: "pending", runAt: at(0) }
    const anothers = { kind: "sync", key: `${OTHER}:issues`, status: "pending", runAt: at(0) }
    const itsJobs = (kind: string, runAt: string) =>
      ["comments", "issues"].map((stream) => ({ kind, key: `${OWN}:${stream}`, status: "pending", runAt }))
    // Each stream's sweep is planned a day after it was chosen, and a resume asks for it again for that day.
    const itsSweeps = itsJobs("sweep", at(24 * 60))
    const queued = jobs(bench)
    await told()
    wakes()

    const paused = await peer.request(1, "sources.pause", { accountId: OWN })
    const resting = [(await listed(OWN))?.status, jobs(bench), await told(), wakes()]
    bench.clock.advance(MINUTE)
    const resumed = await peer.request(2, "sources.resume", { accountId: OWN })

    expect([paused, resumed]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(queued).toEqual([itsCheck, ...itsSweeps, ...itsJobs("sync", at(0)), anothers])
    // Nothing was queued by the pause, so the background work was left to rest.
    expect(resting).toEqual(["paused", [itsCheck, anothers], [[OWN]], 0])
    expect([(await listed(OWN))?.status, jobs(bench), await told(), wakes()]).toEqual([
      "connected",
      [itsCheck, ...itsSweeps, ...itsJobs("sync", at(1)), anothers],
      [[OWN]],
      1
    ])
    expect(reads(bench).slice(0, 2)).toEqual([read("comments", at(1)), read("issues", at(1))])
  })

  test("a pause takes away the account's check that waits for a later time, as the daily one does, and no other account's", async () => {
    const { bench, peer } = await servingChecked()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    await choose(peer, ["issues"])
    enqueue(bench, { ...checkRequest(OWN), delayMs: 86_400_000 })
    enqueue(bench, { ...checkRequest(OTHER), delayMs: 86_400_000 })
    const othersCheck = { kind: "check", key: OTHER, status: "pending", runAt: at(24 * 60) }
    const queued = jobs(bench)

    const paused = await peer.request(1, "sources.pause", { accountId: OWN })

    expect(paused).toEqual(successOf(1, {}))
    expect(queued).toEqual([
      { ...othersCheck, key: OWN },
      othersCheck,
      { kind: "sweep", key: `${OWN}:issues`, status: "pending", runAt: at(24 * 60) },
      { kind: "sync", key: `${OWN}:issues`, status: "pending", runAt: at(0) }
    ])
    // An account that rests is asked nothing of the core's own accord.
    expect(jobs(bench)).toEqual([othersCheck])
  })

  test("a pause leaves the account's check that is due, as one that somebody asked for is", async () => {
    const { bench, peer } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, checkRequest(OWN))

    const paused = await peer.request(1, "sources.pause", { accountId: OWN })

    expect(paused).toEqual(successOf(1, {}))
    expect(jobs(bench)).toEqual([{ kind: "check", key: OWN, status: "pending", runAt: at(0) }])
  })

  test.each([
    ["a day less 1 ms after its last check ended, the daily check is asked for 1 ms on", 86_399_999, 1],
    ["a day after its last check ended, the daily check is due at once", 86_400_000, 0],
    ["three days after its last check ended, the daily check is due at once", 3 * 86_400_000, 0]
  ])("a resume %s", async (_what, sinceTheCheckMs, dueInMs) => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    // Its last check ended a minute after the bench's start.
    STANDS.paused.stand(bench.db)
    bench.clock.advance(MINUTE + sinceTheCheckMs)
    const { peer } = await serving(bench)

    const resumed = await peer.request(1, "sources.resume", { accountId: OWN })

    const now = MINUTE + sinceTheCheckMs
    expect(resumed).toEqual(successOf(1, {}))
    // A stream whose sweep was never planned has its first planned a day on.
    expect(jobs(bench)).toEqual([
      { kind: "check", key: OWN, status: "pending", runAt: afterMs(now + dueInMs) },
      { kind: "sweep", key: `${OWN}:issues`, status: "pending", runAt: afterMs(now + 86_400_000) },
      { kind: "sync", key: `${OWN}:issues`, status: "pending", runAt: afterMs(now) }
    ])
  })

  test("a pause calls off what reads the account once it is stored, and the pause of an account that rests calls nothing off", async () => {
    const { peer, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    wiring()

    const paused = await peer.request(1, "sources.pause", { accountId: OWN })
    const calledOff = wiring()
    const again = await peer.request(2, "sources.pause", { accountId: OWN })

    expect([paused, again]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(calledOff).toEqual([
      ["stopReads", OWN, [[`source.${OWN}.token`, TOKEN]]],
      ["foldersMayHaveChanged", [[`source.${OWN}.token`, TOKEN]]]
    ])
    expect(wiring()).toEqual([])
  })

  test("a pause takes a read away whatever its state, and keeps how far each stream was read", async () => {
    const { bench, peer } = await servingChecked()
    await choose(peer, ["issues", "comments"])
    append(bench, [comment("c1")], { accountId: OWN, stream: "comments", cursor: { line: 2 } })
    const [held] = bench.db.all<{ id: string }>("SELECT id FROM job WHERE kind = 'sync' AND key = ?", `${OWN}:issues`)
    bench.db.run("UPDATE job SET status = 'failed' WHERE kind = 'sync' AND key = ?", `${OWN}:comments`)
    const leased = held !== undefined && leaseJob(bench.db, held.id, { until: at(5), at: at(0) })
    const [events, streams] = [rows(bench.db, "source_event"), rows(bench.db, "sync_stream")]

    const paused = await peer.request(1, "sources.pause", { accountId: OWN })

    expect([leased, paused]).toEqual([true, successOf(1, {})])
    expect(reads(bench)).toEqual([])
    expect(streams).toMatchObject([{ stream: "comments", cursor_json: '{"line":2}' }])
    expect([rows(bench.db, "source_event"), rows(bench.db, "sync_stream")]).toEqual([events, streams])
  })

  test("pausing a paused account, and resuming one that is not, changes and tells nothing", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.connected.stand(bench.db)
    // A read that waits: asked for again, as a resume asks, it would be due at once.
    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })
    const { peer, told, wakes } = await serving(bench)
    const read = [rows(bench.db, "source_account"), rows(bench.db, "job")]

    const resumed = await peer.request(1, "sources.resume", { accountId: OWN })
    const afterResume = [rows(bench.db, "source_account"), rows(bench.db, "job"), await told(), wakes()]
    const paused = await peer.request(2, "sources.pause", { accountId: OWN })
    const rested = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    const toldOfThePause = await told()
    const again = await peer.request(3, "sources.pause", { accountId: OWN })

    expect([resumed, paused, again]).toEqual([successOf(1, {}), successOf(2, {}), successOf(3, {})])
    expect(afterResume).toEqual([...read, [], 0])
    expect(toldOfThePause).toEqual([[OWN]])
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), await told(), wakes()]).toEqual([...rested, [], 0])
    expect(bench.logger.records).toEqual([])
  })

  test("what is chosen while an account is paused is stored and not queued, and is queued when it resumes", async () => {
    const { bench, peer, listed } = await servingChecked()
    await choose(peer, ["issues"])
    await peer.request(1, "sources.pause", { accountId: OWN })
    bench.clock.advance(MINUTE)

    await choose(peer, ["issues", "comments"], JUNE)
    const chosen = [await listed(OWN), reads(bench)]
    bench.clock.advance(MINUTE)
    const resumed = await peer.request(2, "sources.resume", { accountId: OWN })

    // A paused account reads nothing, so none of its first reads is under way.
    const both = (nextRunAt: string | null, reading: typeof UNTOLD | null) =>
      ["issues", "comments"].map((stream) => ({ stream, ...FIRST_READ, nextRunAt, reading }))
    expect(chosen).toEqual([
      expect.objectContaining({
        status: "paused",
        configured: true,
        containers: ["issues", "comments"],
        since: JUNE,
        streams: both(null, null),
        reading: null
      }),
      []
    ])
    expect(resumed).toEqual(successOf(2, {}))
    expect(await listed(OWN)).toMatchObject({
      status: "connected",
      containers: ["issues", "comments"],
      streams: both(at(2), UNTOLD),
      reading: UNTOLD
    })
    expect(reads(bench)).toEqual([read("comments", at(2)), read("issues", at(2))])
  })

  test("a pause whose reads cannot be taken away leaves the account as it was, and tells nobody", async () => {
    const { bench, peer, listed, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, { ...checkRequest(OWN), delayMs: 86_400_000 })
    bench.db.exec("CREATE TRIGGER keep_job BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.pause", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.pause failed inside the core"))
    // An account is never left at rest with a read still queued: it rests and has none, or neither.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([(await listed(OWN))?.status, reads(bench), await told(), wakes()]).toEqual(["connected", [read("issues", at(0))], [], 0])
    expect(wiring()).toEqual([])
  })

  test("a pause that cannot be stored leaves the account's reads queued, and tells nobody", async () => {
    const { bench, peer, listed, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, { ...checkRequest(OWN), delayMs: 86_400_000 })
    bench.db.exec("CREATE TRIGGER keep_status BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.pause", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.pause failed inside the core"))
    // An account that is still read is never left with its reads taken away: it rests and has none, or neither.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([(await listed(OWN))?.status, reads(bench), await told(), wakes()]).toEqual(["connected", [read("issues", at(0))], [], 0])
    expect(wiring()).toEqual([])
  })

  test("a pause whose waiting check cannot be taken away leaves the account as it was, and tells nobody", async () => {
    const { bench, peer, listed, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, { ...checkRequest(OWN), delayMs: 86_400_000 })
    bench.db.exec(
      "CREATE TRIGGER keep_check BEFORE DELETE ON job WHEN old.kind = 'check' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.pause", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.pause failed inside the core"))
    // An account is never left at rest with a check of the next day still to come: it rests and is asked nothing, or neither.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([(await listed(OWN))?.status, reads(bench), await told(), wakes()]).toEqual(["connected", [read("issues", at(0))], [], 0])
    expect(wiring()).toEqual([])
  })

  test("a resume whose reads cannot be queued leaves the account at rest, and tells nobody", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.paused.stand(bench.db)
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const { peer, listed, told, wakes } = await serving(bench)
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.resume", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.resume failed inside the core"))
    // An account is never read again with nothing queued to read it: both are stored, or neither.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect([(await listed(OWN))?.status, await told(), wakes()]).toEqual(["paused", [], 0])
  })

  test("a resume whose daily check cannot be asked for leaves the account at rest, and tells nobody", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.paused.stand(bench.db)
    bench.db.exec(
      "CREATE TRIGGER refuse_check BEFORE INSERT ON job WHEN new.kind = 'check' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )
    const { peer, listed, told, wakes } = await serving(bench)
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.resume", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.resume failed inside the core"))
    // An account is never read again with no check to follow the last: its reads and its check are queued with the change, or nothing is.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect([(await listed(OWN))?.status, await told(), wakes()]).toEqual(["paused", [], 0])
  })

  test("a resume that cannot be stored queues no read for the account, which still rests, and tells nobody", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.paused.stand(bench.db)
    bench.db.exec("CREATE TRIGGER keep_status BEFORE UPDATE ON source_account BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const { peer, listed, told, wakes } = await serving(bench)
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.resume", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.resume failed inside the core"))
    // An account that still rests is never left with a read queued: both are stored, or neither.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect([(await listed(OWN))?.status, await told(), wakes()]).toEqual(["paused", [], 0])
  })

  test("pauses an account whose status is error as one that is read, and leaves it as it is when asked to resume", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, status: "error" })
    STANDS.connected.stand(bench.db)
    const { peer, listed, told } = await serving(bench)

    const resumed = await peer.request(1, "sources.resume", { accountId: OWN })
    const marked = [(await listed(OWN))?.status, reads(bench), await told()]
    const paused = await peer.request(2, "sources.pause", { accountId: OWN })

    expect([resumed, paused]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(marked).toEqual(["error", [], []])
    expect([(await listed(OWN))?.status, await told()]).toEqual(["paused", [[OWN]]])
  })
})

describe("the copies of an account's code", () => {
  const COPY = {
    committedAt: at(0),
    files: 1_270,
    checkedAt: at(5),
    reading: { done: 100, total: 340 },
    error: null
  }

  test("are listed with the account by the repository each is of, and those of another account are not", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    const { copies, listed } = await serving(bench)
    copies.push({ accountId: OWN, repositoryId: "5501", ...COPY }, { accountId: OTHER, repositoryId: "5502", ...COPY })

    expect((await listed(OWN))?.code).toEqual([{ container: "5501", ...COPY }])
  })

  test("are asked for anew when the account is read now, and only then", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.connected.stand(bench.db)
    const { peer, wiring } = await serving(bench)

    await peer.request(1, "sources.syncNow", { accountId: OWN })
    const now = wiring().map(([name, accountId]) => [name, accountId])
    await peer.request(2, "sources.sweepNow", { accountId: OWN })

    expect(now).toEqual([["readCode", OWN]])
    expect(wiring()).toEqual([])
  })
})

describe("sources.syncNow", () => {
  test("resume and read now build no connector", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.paused.stand(bench.db)
    // The streams as a connector named them when they were chosen: asked today, the tracker would name the issues alone.
    saveAccountConfig(bench.db, OWN, { containers: ["issues"], since: null, options: {} }, ["issues", "archive"])
    const { tracker, peer } = await serving(bench)

    const resumed = await peer.request(1, "sources.resume", { accountId: OWN })
    const afterResume = reads(bench)
    bench.db.run("DELETE FROM job")
    bench.clock.advance(MINUTE)
    const now = await peer.request(2, "sources.syncNow", { accountId: OWN })

    expect([resumed, now]).toEqual([successOf(1, {}), successOf(2, {})])
    expect(afterResume).toEqual([read("archive", at(0)), read("issues", at(0))])
    expect(reads(bench)).toEqual([read("archive", at(1)), read("issues", at(1))])
    expect([tracker.builds, tracker.calls]).toEqual([[], []])
  })

  test("read now brings a waiting read forward, keeps its cursor and tells nobody", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.connected.stand(bench.db)
    saveAccountConfig(bench.db, OWN, { containers: ["issues", "comments"], since: JUNE, options: {} }, ["issues", "comments"])
    saveCursor(bench.db, { accountId: OWN, stream: "issues" }, { cursor: { line: 2 }, windowEnd: at(0), at: at(0) })
    enqueue(bench, { ...syncRequest(OWN, "issues"), delayMs: 60_000 })
    const { peer, told, wakes } = await serving(bench)
    const [waiting, account, streams] = [reads(bench), rows(bench.db, "source_account"), rows(bench.db, "sync_stream")]
    bench.clock.advance(1_000)

    const answer = await peer.request(1, "sources.syncNow", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    expect(waiting).toEqual([read("issues", at(1))])
    // The read that waited is due at the clock's time, and the stream that had none has one: neither starts anywhere new.
    expect(reads(bench)).toEqual([read("comments", at(0, 1)), read("issues", at(0, 1))])
    expect(streams).toMatchObject([{ stream: "issues", cursor_json: '{"line":2}', reconcile: 0 }])
    expect([rows(bench.db, "source_account"), rows(bench.db, "sync_stream")]).toEqual([account, streams])
    // Nothing the listing says has changed, so nobody is told: the background work alone is woken.
    expect([await told(), wakes(), bench.logger.records]).toEqual([[], 1, []])
  })

  test("read now is refused for a paused account, and a refusal tells nobody", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.paused.stand(bench.db)
    const { peer, told, wakes } = await serving(bench)
    const before = rows(bench.db, "source_account")

    const refusal = await peer.request(1, "sources.syncNow", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "conflict", "the account is paused: resume it first"))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual([before, []])
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("read now queues a read of every stream the account stores, or of none", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS.connected.stand(bench.db)
    saveAccountConfig(bench.db, OWN, { containers: ["issues", "comments"], since: null, options: {} }, ["issues", "comments"])
    // The second read that is queued is refused, whichever stream's it is.
    bench.db.exec(
      "CREATE TRIGGER only_one BEFORE INSERT ON job WHEN EXISTS (SELECT 1 FROM job) BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
    )
    const { peer, told, wakes } = await serving(bench)

    const refusal = await peer.request(1, "sources.syncNow", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.syncNow failed inside the core"))
    expect([rows(bench.db, "job"), await told(), wakes()]).toEqual([[], [], 0])
  })

  test("reads an account whose status is error now, as one that is connected", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, status: "error" })
    STANDS.connected.stand(bench.db)
    const { peer } = await serving(bench)

    expect(await peer.request(1, "sources.syncNow", { accountId: OWN })).toEqual(successOf(1, {}))
    expect(reads(bench)).toEqual([read("issues", at(0))])
  })
})

/** Has the core's own account stand that way, with the sweep of its issues held back at the bench's start: its id. */
function heldAs(bench: Bench, standing: Standing): string {
  insertManagedAccount(bench.db, OWN_ACCOUNT)
  STANDS[standing].stand(bench.db)
  holdSweep(bench.db, { accountId: OWN, stream: "issues" }, 0)
  return OWN
}

// The accounts for which no sweep is asked for or let go on, each with what stores it and answers its id, and the refusal.
// Each that the store holds has a sweep held back, so that a refusal is shown to leave it as it was.
const REFUSED_FOR_A_SWEEP: [code: ErrorCode, as: string, stand: (bench: Bench) => string, message: string][] = [
  ["not_found", "is unknown", () => OTHER, NOT_THE_CORES],
  [
    "not_found",
    "is not the core's to change",
    (bench) => {
      holdSweep(bench.db, { accountId: ACCOUNT, stream: "issues" }, 0)
      return ACCOUNT
    },
    NOT_THE_CORES
  ],
  ["conflict", "is not set up", (bench) => heldAs(bench, "passed"), NOT_SET_UP],
  ["conflict", "is paused", (bench) => heldAs(bench, "paused"), RESTS]
]

describe.each<[method: MethodName, more: object]>([
  ["sources.sweepNow", {}],
  ["sources.confirmSweep", { stream: "issues", at: afterMs(0) }]
])("%s", (method, more) => {
  test.each(REFUSED_FOR_A_SWEEP)("is refused as %s for an account that %s", async (code, _as, stand, message) => {
    const bench = openBench()
    const accountId = stand(bench)
    const { peer, told, wakes } = await serving(bench)
    const before = [rows(bench.db, "sweep"), rows(bench.db, "job")]

    const refusal = await peer.request(1, method, { accountId, ...more })

    expect(refusal).toEqual(errorOf(1, code, message))
    // A sweep that waited still waits.
    expect([rows(bench.db, "sweep"), rows(bench.db, "job")]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[], 0])
  })
})

describe("sources.sweepNow", () => {
  const of = (stream: string): StreamRef => ({ accountId: OWN, stream })

  test("makes every stream of the account due now and answers at once", async () => {
    const bench = openBench()
    heldAs(bench, "connected")
    saveAccountConfig(bench.db, OWN, { containers: ["issues", "comments"], since: null, options: {} }, ["issues", "comments", "docs"])
    planSweep(bench.db, of("comments"), { dueAt: afterMs(86_400_000), at: at(0) })
    enqueue(bench, { ...sweepRequest(OWN, "comments"), delayMs: 86_400_000 })
    // One whose own read the source refused is asked for as any other: its run gives the sweep up with the block's code.
    markStreamBlocked(bench.db, of("comments"), { code: "stream_gone", at: at(0) })
    const { peer, told, wakes, wiring } = await serving(bench)
    bench.clock.advance(3_600_000)

    const answer = await peer.request(1, "sources.sweepNow", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    // The held sweep stands under the time it was held at, and no sweep was planned for the docs until now.
    expect(["issues", "comments", "docs"].map((stream) => readSweep(bench.db, of(stream)))).toMatchObject([
      { phase: "held", heldAt: afterMs(0), dueAt: afterMs(3_600_000) },
      { phase: "idle", dueAt: afterMs(3_600_000) },
      { phase: "idle", dueAt: afterMs(3_600_000) }
    ])
    expect(jobs(bench)).toEqual(
      ["comments", "docs", "issues"].map((stream) => ({
        kind: "sweep",
        key: `${OWN}:${stream}`,
        status: "pending",
        runAt: afterMs(3_600_000)
      }))
    )
    // Nothing the list says of the account changes by the call, so nobody is told.
    expect([await told(), wakes(), wiring()]).toEqual([[], 1, []])
  })
})

describe("sources.confirmSweep", () => {
  const ISSUES: StreamRef = { accountId: OWN, stream: "issues" }

  test("is refused when no sweep of that stream and time waits", async () => {
    const bench = openBench()
    heldAs(bench, "connected")
    saveAccountConfig(bench.db, OWN, { containers: ["issues", "comments"], since: null, options: {} }, ["issues", "comments"])
    planSweep(bench.db, { accountId: OWN, stream: "comments" }, { dueAt: afterMs(86_400_000), at: at(0) })
    // A stream that is read no more keeps the row of its sweep, held back or not.
    holdSweep(bench.db, { accountId: OWN, stream: "archive" }, 0)
    const { peer, told, wakes } = await serving(bench)
    const before = [rows(bench.db, "sweep"), rows(bench.db, "job")]
    const confirm = (id: number, stream: string, heldAt: string): Promise<unknown> =>
      peer.request(id, "sources.confirmSweep", { accountId: OWN, stream, at: heldAt })

    const refusals = [
      await confirm(1, "archive", afterMs(0)),
      await confirm(2, "comments", afterMs(0)),
      await confirm(3, "issues", afterMs(1)),
      await confirm(4, "issues", afterMs(-1))
    ]

    expect(refusals).toEqual([1, 2, 3, 4].map((id) => errorOf(id, "conflict", NO_SWEEP_WAITS)))
    expect([rows(bench.db, "sweep"), rows(bench.db, "job")]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[], 0])
  })

  test("releases the held sweep to the re-read, puts the next sweep a day on, and tells that the list changed", async () => {
    const bench = openBench()
    heldAs(bench, "connected")
    const { peer, told, wakes, wiring } = await serving(bench)
    const held = readSweep(bench.db, ISSUES)
    bench.clock.advance(3_600_000)

    const answer = await peer.request(1, "sources.confirmSweep", { accountId: OWN, stream: "issues", at: afterMs(0) })

    expect(answer).toEqual(successOf(1, {}))
    expect(held).toMatchObject({ phase: "held", heldAt: afterMs(0), dueAt: afterMs(86_400_000), judged: 25, missing: 21 })
    expect(readSweep(bench.db, ISSUES)).toEqual({ ...held, phase: "reading", heldAt: null, dueAt: afterMs(3_600_000 + 86_400_000) })
    expect(jobs(bench)).toEqual([{ kind: "refetch", key: `${OWN}:issues`, status: "pending", runAt: afterMs(3_600_000) }])
    expect([await told(), wakes(), wiring()]).toEqual([[[OWN]], 1, []])
  })

  test("releases the held sweep of a stream whose own read the source refused, as of any other", async () => {
    const bench = openBench()
    heldAs(bench, "connected")
    markStreamBlocked(bench.db, ISSUES, { code: "forbidden", at: at(1) })
    const { peer, told } = await serving(bench)

    const answer = await peer.request(1, "sources.confirmSweep", { accountId: OWN, stream: "issues", at: afterMs(0) })

    // What was released waits, as what is set aside waits, for a read of the stream that reaches its window's end.
    expect(answer).toEqual(successOf(1, {}))
    expect(readSweep(bench.db, ISSUES)).toMatchObject({ phase: "reading", heldAt: null })
    expect(await told()).toEqual([[OWN]])
  })
})

describe("sources.remove", () => {
  const REMOVAL = { kind: "disconnect", key: OWN, status: "pending" }

  test("marks the account as on its way out, queues its removal in place of its jobs, forgets its secrets and tells", async () => {
    const { bench, secrets, peer, list, told, wakes } = await servingChecked()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    secrets.set(`source.${OTHER}.token`, OTHER_TOKEN)
    secrets.set("openai.apiKey", "made-up-numbat-key")
    await choose(peer, ["issues", "comments"])
    enqueue(bench, checkRequest(OWN))
    enqueue(bench, checkRequest(OTHER))
    enqueue(bench, syncRequest(OTHER, "issues"))
    const others = [
      { kind: "check", key: OTHER, status: "pending", runAt: at(0) },
      { kind: "sync", key: `${OTHER}:issues`, status: "pending", runAt: at(0) }
    ]
    const stored = (): { id: string }[] => bench.db.all("SELECT * FROM source_account ORDER BY rowid")
    const [before, accounts] = [[jobs(bench), secrets.names()], stored()]
    const logged = bench.logger.records.length
    await told()
    wakes()
    bench.clock.advance(MINUTE)

    const answer = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    expect(before).toEqual([
      [
        { kind: "check", key: OWN, status: "pending", runAt: at(0) },
        others[0],
        { kind: "sweep", key: `${OWN}:comments`, status: "pending", runAt: at(24 * 60) },
        { kind: "sweep", key: `${OWN}:issues`, status: "pending", runAt: at(24 * 60) },
        { kind: "sync", key: `${OWN}:comments`, status: "pending", runAt: at(0) },
        { kind: "sync", key: `${OWN}:issues`, status: "pending", runAt: at(0) },
        others[1]
      ],
      [`source.${OWN}.token`, `source.${OTHER}.token`, "openai.apiKey"]
    ])
    expect(jobs(bench)).toEqual([others[0], { ...REMOVAL, runAt: at(1) }, others[1]])
    expect(bench.db.all("SELECT payload_json FROM job WHERE kind = 'disconnect'")).toEqual([
      { payload_json: JSON.stringify({ accountId: OWN }) }
    ])
    expect(secrets.names()).toEqual([`source.${OTHER}.token`, "openai.apiKey"])
    // The mark is all that changed of the store's accounts: what was read through this one goes in the background.
    expect(accounts).toHaveLength(3)
    expect(stored()).toEqual(accounts.map((account) => (account.id === OWN ? { ...account, status: "disconnected" } : account)))
    expect(await list()).toMatchObject({ result: { accounts: [{ accountId: ACCOUNT }, { accountId: OTHER }] } })
    expect([await told(), wakes()]).toEqual([[[OWN]], 1])
    expect(bench.logger.records.slice(logged)).toEqual([{ level: "info", scope: "sources", event: "removed", fields: { accountId: OWN } }])
  })

  test("calls off a read and a check of the account, gives up its grant, and says that credentials may have changed once it has forgotten its secrets, an offered one among them", async () => {
    const { bench, secrets, peer, wiring } = await servingChecked()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    secrets.set(`source.${OTHER}.token`, OTHER_TOKEN)
    await peer.request(1, "sources.replaceCredential", { accountId: OWN, secrets: { token: "made-up-wombat-token" } })
    const heldBefore = held(secrets)
    wiring()

    const answer = await peer.request(2, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(2, {}))
    expect(wiring()).toEqual([
      // The account's own read and check and no other's, as soon as the removal is stored: its secrets are still held then.
      ["stopReads", OWN, heldBefore],
      ["stopChecks", OWN, heldBefore],
      // Given up while the account's secrets, which it is asked with, are still held.
      ["releaseGrant", OWN, heldBefore],
      // With them the watch of its folder, where it is a folder's.
      ["foldersMayHaveChanged", heldBefore],
      // Said once, with nothing of the account in the core's hands any more, an offered secret included: what is held is another account's.
      ["credentialsMayHaveChanged", [[`source.${OTHER}.token`, OTHER_TOKEN]]]
    ])
  })

  test("removes an account that was only connected: nothing of it was held, checked or chosen", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    const { secrets, peer, listed, told, wakes } = await serving(bench)

    const answer = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    expect([readAccount(bench.db, OWN)?.status, await listed(OWN), jobs(bench)]).toEqual([
      "disconnected",
      undefined,
      [{ ...REMOVAL, runAt: at(0) }]
    ])
    expect([secrets.names(), await told(), wakes()]).toEqual([[], [[OWN]], 1])
  })

  test("is answered not_found when it is asked a second time, and leaves the removal under way as it is", async () => {
    const { bench, peer, told, wakes, wiring } = await servingChecked()
    await peer.request(1, "sources.remove", { accountId: OWN })
    const removed = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...bench.logger.records]]
    await told()
    wakes()
    wiring()

    const again = await peer.request(2, "sources.remove", { accountId: OWN })

    expect(again).toEqual(errorOf(2, "not_found", NOT_THE_CORES))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), bench.logger.records]).toEqual(removed)
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
  })

  test("forgets a credential offered in the account's place, and how it stood, with the account", async () => {
    const { bench, secrets, candidates, peer, listed } = await servingChecked()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: OTHER, createdAt: at(2) })
    saveCheckAnswer(bench.db, OTHER, { at: at(2), identity: MAYA, answer: OFFERED })
    const first = offered(await peer.request(1, "sources.replaceCredential", { accountId: OWN, secrets: { token: OTHER_TOKEN } }))
    const wombat = { accountId: OTHER, secrets: { token: "made-up-wombat-token" } }
    const second = offered(await peer.request(2, "sources.replaceCredential", wombat))
    const before = [held(secrets), [...candidates]]

    const answer = await peer.request(3, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(3, {}))
    expect(before).toEqual([
      [
        [`source.${OWN}.token`, TOKEN],
        [`candidate.${OWN}.token`, OTHER_TOKEN],
        [`candidate.${OTHER}.token`, "made-up-wombat-token"]
      ],
      [
        [OWN, { offerId: first, state: "checking", problem: null }],
        [OTHER, { offerId: second, state: "checking", problem: null }]
      ]
    ])
    // The account beside it has its offer still, and the check that was queued for it.
    expect(held(secrets)).toEqual([[`candidate.${OTHER}.token`, "made-up-wombat-token"]])
    expect([...candidates]).toEqual([[OTHER, { offerId: second, state: "checking", problem: null }]])
    expect((await listed(OTHER))?.candidate).toEqual({ offerId: second, state: "checking", problem: null })
    expect(jobs(bench)).toEqual([
      { kind: "check", key: OTHER, status: "pending", runAt: at(0) },
      { kind: "disconnect", key: OWN, status: "pending", runAt: at(0) }
    ])
  })

  // What a removal forgets goes by the slots of the account's source, and Linear keeps its key in a slot of its own.
  test("forgets the key of an account of Linear, and a key offered in its place", async () => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, source: "linear" })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: OFFERED })
    const { secrets, candidates, peer, listed } = await serving(bench)
    await peer.request(1, "sources.setSecret", { accountId: OWN, slot: "apiKey", value: TOKEN })
    await peer.request(2, "sources.replaceCredential", { accountId: OWN, secrets: { apiKey: OTHER_TOKEN } })
    const before = [held(secrets), (await listed(OWN))?.secrets]

    const answer = await peer.request(3, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(3, {}))
    expect(before).toEqual([
      [
        [`source.${OWN}.apiKey`, TOKEN],
        [`candidate.${OWN}.apiKey`, OTHER_TOKEN]
      ],
      [{ slot: "apiKey", held: true }]
    ])
    expect([held(secrets), [...candidates]]).toEqual([[], []])
  })

  test("keeps a credential that is being checked for an account whose removal could not be stored", async () => {
    const { bench, secrets, candidates, peer, listed } = await servingChecked()
    const offerId = offered(await peer.request(1, "sources.replaceCredential", { accountId: OWN, secrets: { token: OTHER_TOKEN } }))
    bench.db.exec("CREATE TRIGGER keep_job BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const refusal = await peer.request(2, "sources.remove", { accountId: OWN })

    expect(refusal).toEqual(errorOf(2, "internal", "sources.remove failed inside the core"))
    // The account is still there, and so is its offer: the check that was queued for it has a credential to ask about.
    expect(held(secrets)).toEqual([
      [`source.${OWN}.token`, TOKEN],
      [`candidate.${OWN}.token`, OTHER_TOKEN]
    ])
    expect([...candidates]).toEqual([[OWN, { offerId, state: "checking", problem: null }]])
    expect(await listed(OWN)).toMatchObject({ status: "connected", checking: true, candidate: { offerId, state: "checking" } })
  })

  test("leaves the account, its jobs and its secrets as they were when its jobs cannot be taken away", async () => {
    const { bench, secrets, peer, listed, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, checkRequest(OWN))
    bench.db.exec("CREATE TRIGGER keep_job BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...bench.logger.records]]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.remove failed inside the core"))
    // The mark and the queued removal went back with the jobs that could not go: an account is removed whole or not at all.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), bench.logger.records]).toEqual(before)
    expect([secrets.names(), (await listed(OWN))?.status, await told(), wakes()]).toEqual([[`source.${OWN}.token`], "connected", [], 0])
    expect(wiring()).toEqual([])
  })

  test("leaves the account, its jobs and its secrets as they were when its removal cannot be queued", async () => {
    const { bench, secrets, peer, listed, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    enqueue(bench, checkRequest(OWN))
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), [...bench.logger.records]]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.remove failed inside the core"))
    // Its check, its sweep and its read are queued still: an account that stays is not left without the jobs it had.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), bench.logger.records]).toEqual(before)
    expect(jobs(bench)).toEqual([
      { kind: "check", key: OWN, status: "pending", runAt: at(0) },
      { kind: "sweep", key: `${OWN}:issues`, status: "pending", runAt: at(24 * 60) },
      { kind: "sync", key: `${OWN}:issues`, status: "pending", runAt: at(0) }
    ])
    expect([secrets.names(), (await listed(OWN))?.status, await told(), wakes()]).toEqual([[`source.${OWN}.token`], "connected", [], 0])
    expect(wiring()).toEqual([])
  })

  /** The made-up secret of each slot of a Google account, `animal` telling one account's from another's. */
  function googleSecrets(accountId: string, animal: string): [name: string, value: string][] {
    return SOURCE_SECRET_SLOTS.google.map((slot) => [`source.${accountId}.${slot}`, `made-up-${animal}-${slot}`])
  }

  /** Two accounts of Google, the core's own and another, each with its secrets, a row of its calendar, its read state and its next read. */
  function benchOfGoogle(): { bench: Bench; secrets: Secrets } {
    const bench = openBench()
    const secrets = memorySecrets()
    const review: CalendarRow = {
      eventId: "made-up-review",
      startsAt: at(30),
      endsAt: at(60),
      title: "Made-up ledger review",
      description: "",
      organizer: null,
      attendees: [],
      conferenceUrl: null,
      link: null,
      updatedAt: null
    }
    for (const [accountId, animal, minute] of [
      [OWN, "quoll", 1],
      [OTHER, "numbat", 2]
    ] as const) {
      insertManagedAccount(bench.db, { ...OWN_ACCOUNT, id: accountId, source: "google", label: "google", createdAt: at(minute) })
      for (const [name, value] of googleSecrets(accountId, animal)) secrets.set(name, value)
      replaceCalendarWindow(bench.db, accountId, { from: at(0), to: at(60), rows: [review], leftOut: [], at: at(0) })
      saveCalendarRead(bench.db, accountId, { at: at(0), error: null, limitedUntil: null })
      enqueue(bench, { ...calendarRequest(accountId), delayMs: 5 * MINUTE })
    }
    return { bench, secrets }
  }

  /** The rows of the calendar's two tables, of every account whatever its status, each with the columns named. */
  function calendarTables({ db }: Bench, columns = "*"): unknown[] {
    return ["calendar_event", "calendar_read"].map((table) => db.all(`SELECT ${columns} FROM ${table} ORDER BY rowid`))
  }

  test("erases a Google account's calendar and takes its read off the queue in its own transaction, and gives up its grant once while its secrets are still held", async () => {
    const { bench, secrets } = benchOfGoogle()
    const { peer, wiring } = await serving(bench, { secrets })
    const heldBefore = held(secrets)

    const answer = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(answer).toEqual(successOf(1, {}))
    // No job runs here, so the removal's steps, which would take the account's row and its calendar with it, have not begun.
    expect(readAccount(bench.db, OWN)?.status).toBe("disconnected")
    expect(calendarTables(bench, "account_id AS accountId")).toEqual([[{ accountId: OTHER }], [{ accountId: OTHER }]])
    expect(jobs(bench)).toEqual([
      { kind: "calendar", key: OTHER, status: "pending", runAt: at(5) },
      { ...REMOVAL, runAt: at(0) },
      // A row went, which the database's log file holds until it is emptied.
      { kind: "truncate-log", key: "truncate-log", status: "pending", runAt: at(0, 2) }
    ])
    expect(wiring()).toEqual([
      ["stopReads", OWN, heldBefore],
      ["stopChecks", OWN, heldBefore],
      ["releaseGrant", OWN, heldBefore],
      ["foldersMayHaveChanged", heldBefore],
      ["credentialsMayHaveChanged", googleSecrets(OTHER, "numbat")]
    ])
  })

  test("leaves a Google account, its jobs, its calendar and its secrets as they were, and gives up no grant, when its calendar cannot be erased", async () => {
    const { bench, secrets } = benchOfGoogle()
    const { peer, listed, told, wakes, wiring } = await serving(bench, { secrets })
    bench.db.exec("CREATE TRIGGER keep_calendar BEFORE DELETE ON calendar_event BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), calendarTables(bench), held(secrets)]

    const refusal = await peer.request(1, "sources.remove", { accountId: OWN })

    expect(refusal).toEqual(errorOf(1, "internal", "sources.remove failed inside the core"))
    // The mark and the queued removal went back with the rows that could not go: an account is removed whole or not at all.
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), calendarTables(bench), held(secrets)]).toEqual(before)
    expect([(await listed(OWN))?.status, await told(), wakes(), wiring()]).toEqual(["connected", [], 0, []])
  })
})

describe("sources.replaceCredential", () => {
  const NAMED_NOBODY = "no check has named who the account's credential acts as, so another cannot be held against it"
  const STILL_CHECKED = "a credential offered for the account is still being checked"
  const NOT_KEPT = "sources.replaceCredential params are invalid: secrets: the account's source keeps no secret there"
  const OWN_HELD = [`source.${OWN}.token`, TOKEN]
  const OFFER_HELD = [`candidate.${OWN}.token`, OTHER_TOKEN]
  const OFFER = { accountId: OWN, secrets: { token: OTHER_TOKEN } }

  /** Has the tracker answer by the token it is shown: the account's own acts as the tracker's person, any other as `actsAs`. */
  function answeringByToken(tracker: ScriptedSource, actsAs: AccountIdentity): string[] {
    const shown: string[] = []
    tracker.checks((secrets, passed) => {
      shown.push(secrets.token ?? "")
      return secrets.token === TOKEN ? passed : { ...passed, identity: actsAs }
    })
    return shown
  }

  /** The methods over a bench whose own account is of the source that reads a folder: its check has passed, and named nobody. */
  async function servingFolder() {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, config: { containers: [], since: null, options: { path: SMALL_WORKSPACE } } })
    const methods = await serving(bench, { entry: () => CONNECTORS.fixture })
    await methods.peer.request("check", "sources.check", { accountId: OWN })
    await methods.check()
    return methods
  }

  test("holds an offer beside the account's own secret, says that it is being checked, queues the check, wakes and tells", async () => {
    const { bench, tracker, secrets, candidates, peer, logs, listed, told, wakes } = await servingChecked()
    const before = [rows(bench.db, "source_account"), [...bench.logger.records], tracker.calls.length]
    bench.clock.advance(MINUTE)

    const answer = await peer.request(1, "sources.replaceCredential", OFFER)

    const offerId = offered(answer)
    const standing = { offerId, state: "checking", problem: null }
    // An id as the core draws its own: ten digits of the time and sixteen drawn, of Crockford's base 32.
    expect(offerId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(answer).toEqual(successOf(1, { offerId }))
    expect(held(secrets)).toEqual([OWN_HELD, OFFER_HELD])
    expect([...candidates]).toEqual([[OWN, standing]])
    expect(await listed(OWN)).toMatchObject({
      identity: SCRIPTED,
      checking: true,
      check: { at: at(0), error: null, answer: OFFERED },
      secrets: [{ slot: "token", held: true }],
      candidate: standing
    })
    expect(jobs(bench)).toEqual([{ kind: "check", key: OWN, status: "pending", runAt: at(1) }])
    // The call stored nothing of the account, asked its source nothing and logged nothing: the check it queued does the asking.
    expect([rows(bench.db, "source_account"), bench.logger.records, tracker.calls.length]).toEqual(before)
    expect([await told(), wakes()]).toEqual([[[OWN]], 1])
    for (const log of logs) log.assertNoContent(["quoll", "numbat"])
  })

  test("says that credentials may have changed once it holds the offer, and then calls off what reads the account", async () => {
    const { peer, wiring } = await servingChecked()

    await peer.request(1, "sources.replaceCredential", OFFER)

    expect(wiring()).toEqual([
      // Said with the offer in the core's hands: its check has to reach the source with it, also where the account's own is not held.
      ["credentialsMayHaveChanged", [OWN_HELD, OFFER_HELD]],
      // The offer's check is a job, and one job runs at a time: a read that is under way would keep it waiting.
      ["stopReads", OWN, [OWN_HELD, OFFER_HELD]]
    ])
  })

  test.each<[string, AccountIdentity, object]>([
    ["takes into use one that acts as the account's own person", SCRIPTED, { state: "accepted", problem: null }],
    ["forgets one that acts as somebody else", MAYA, { state: "refused", problem: "other_identity" }]
  ])("the check it queued %s, and the listing says so under the offer's id", async (_what, actsAs, settled) => {
    const { bench, tracker, secrets, candidates, peer, logs, listed, told, check } = await servingChecked()
    const shown = answeringByToken(tracker, actsAs)
    const checked = await listed(OWN)
    bench.clock.advance(MINUTE)
    const offerId = offered(await peer.request(1, "sources.replaceCredential", OFFER))

    const summary = await check()

    const accepted = actsAs === SCRIPTED
    expect(summary).toEqual({ done: 1, failed: 0 })
    expect(shown).toEqual([OTHER_TOKEN])
    expect(held(secrets)).toEqual([[`source.${OWN}.token`, accepted ? OTHER_TOKEN : TOKEN]])
    expect([...candidates]).toEqual([[OWN, { offerId, ...settled }]])
    // A refused offer leaves the account's check as it was; an accepted one is the account's check, dated when it was answered.
    expect(await listed(OWN)).toEqual({
      ...checked,
      check: { at: at(accepted ? 1 : 0), error: null, answer: OFFERED },
      candidate: { offerId, ...settled }
    })
    // Told by the call, since an offer is then being checked, and by the check as it ended.
    expect([await told(), jobs(bench)]).toEqual([[[OWN], [OWN]], []])
    for (const log of logs) log.assertNoContent(["quoll", "numbat", "Maya", "u-maya"])
  })

  test("takes an offer for an account whose own secret is not held, and holds it as the account's own once accepted", async () => {
    const { secrets, peer, listed, check } = await servingChecked()
    // As after a start at which the secret that was saved could not be handed over.
    secrets.set(`source.${OWN}.token`, null)
    const unheld = (await listed(OWN))?.secrets

    const offerId = offered(await peer.request(1, "sources.replaceCredential", OFFER))
    await check()

    expect(unheld).toEqual([{ slot: "token", held: false }])
    expect(held(secrets)).toEqual([[`source.${OWN}.token`, OTHER_TOKEN]])
    expect(await listed(OWN)).toMatchObject({
      secrets: [{ slot: "token", held: true }],
      candidate: { offerId, state: "accepted", problem: null }
    })
  })

  // A pause stops reading, and no check: a credential is replaced while its account rests.
  test.each(["paused", "error"] as const)("takes an offer for an account whose status is %s as for one that is read", async (status) => {
    const { secrets, peer, listed, check } = await servingChecked({ status })

    const offerId = offered(await peer.request(1, "sources.replaceCredential", OFFER))
    await check()

    expect(held(secrets)).toEqual([[`source.${OWN}.token`, OTHER_TOKEN]])
    expect(await listed(OWN)).toMatchObject({ status, candidate: { offerId, state: "accepted", problem: null } })
  })

  test.each<[string, () => ReturnType<typeof serving>]>([
    ["was never checked", () => servingHeld()],
    [
      "has only been refused by its source",
      async () => {
        const methods = await servingHeld()
        methods.tracker.checks({ ...REFUSAL, identity: null })
        await methods.peer.request("check", "sources.check", { accountId: OWN })
        await methods.check()
        return methods
      }
    ],
    ["passed the check of a source that names nobody", servingFolder],
    [
      "passed such a check and is set up",
      async () => {
        const methods = await servingFolder()
        await choose(methods.peer, ["docs"])
        return methods
      }
    ]
  ])("refuses a candidate for an account that %s: no check has named an identity for it", async (_what, arrange) => {
    const { bench, secrets, candidates, peer, listed, told, wakes, wiring } = await arrange()
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets), [...bench.logger.records]]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, "sources.replaceCredential", OFFER)

    expect(refusal).toEqual(errorOf(1, "conflict", NAMED_NOBODY))
    expect(await listed(OWN)).toMatchObject({ identity: null, candidate: null })
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets), bench.logger.records]).toEqual(before)
    expect([[...candidates], await told(), wakes(), wiring()]).toEqual([[], [], 0, []])
  })

  test("refuses a second offer while the first is being checked, and keeps the first as it is held", async () => {
    const { bench, secrets, candidates, peer, logs, told, wakes, wiring } = await servingChecked()
    const offerId = offered(await peer.request(1, "sources.replaceCredential", OFFER))
    const first = [held(secrets), [...candidates], jobs(bench)]
    await told()
    wakes()
    wiring()
    bench.clock.advance(MINUTE)

    const refusal = await peer.request(2, "sources.replaceCredential", { accountId: OWN, secrets: { token: "made-up-wombat-token" } })

    expect(refusal).toEqual(errorOf(2, "conflict", STILL_CHECKED))
    expect(first).toEqual([
      [OWN_HELD, OFFER_HELD],
      [[OWN, { offerId, state: "checking", problem: null }]],
      [{ kind: "check", key: OWN, status: "pending", runAt: at(0) }]
    ])
    // The first offer is the one its check will ask about: nothing of the second is held anywhere.
    expect([held(secrets), [...candidates], jobs(bench)]).toEqual(first)
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
    for (const log of logs) log.assertNoContent(["wombat"])
  })

  test.each<[string, AccountIdentity]>([
    ["accepted", SCRIPTED],
    ["refused", MAYA]
  ])("takes a new offer once the one before is %s, under an id of its own", async (state, actsAs) => {
    const { tracker, secrets, candidates, peer, listed, check } = await servingChecked()
    answeringByToken(tracker, actsAs)
    const first = offered(await peer.request(1, "sources.replaceCredential", OFFER))
    await check()
    const settled = (await listed(OWN))?.candidate

    const second = offered(
      await peer.request(2, "sources.replaceCredential", { accountId: OWN, secrets: { token: "made-up-wombat-token" } })
    )

    expect(settled).toMatchObject({ offerId: first, state })
    expect(second).not.toBe(first)
    expect([...candidates]).toEqual([[OWN, { offerId: second, state: "checking", problem: null }]])
    expect(held(secrets)).toEqual([
      [`source.${OWN}.token`, state === "accepted" ? OTHER_TOKEN : TOKEN],
      [`candidate.${OWN}.token`, "made-up-wombat-token"]
    ])
  })

  // The slots are each source's own, and an offer is refused whole: a kept slot beside one that is not kept is not taken either.
  test.each<[string, string[]]>([
    ["meeting", ["token"]],
    ["linear", ["token"]],
    ["linear", ["apiKey", "token"]],
    ["fixture", ["apiKey"]]
  ])("refuses for an account of %s an offer that names %j, a slot its source does not keep among them", async (source, slots) => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, source })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: MAYA, answer: OFFERED })
    const { secrets, candidates, peer, logs, listed, told, wakes, wiring } = await serving(bench)
    const offer = { accountId: OWN, secrets: Object.fromEntries(slots.map((slot) => [slot, OTHER_TOKEN])) }

    const refusal = await peer.request(1, "sources.replaceCredential", offer)

    expect(refusal).toEqual(errorOf(1, "invalid_params", NOT_KEPT))
    expect([held(secrets), [...candidates], rows(bench.db, "job"), bench.logger.records]).toEqual([[], [], [], []])
    expect((await listed(OWN))?.candidate).toBeNull()
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
    for (const log of logs) log.assertNoContent(["numbat"])
  })

  // How an account stands is looked at before what was sent for it: a refusal for its state comes before one for a slot.
  test.each<[string, (db: Db, candidates: Candidates) => void, string]>([
    ["no check has named an identity for", () => {}, NAMED_NOBODY],
    [
      "an offer is being checked for",
      (db, candidates) => {
        saveCheckAnswer(db, OWN, { at: at(1), identity: MAYA, answer: OFFERED })
        // No method takes an offer for an account whose source keeps no slot: this one is given an offer that waits all the same.
        candidates.set(OWN, { offerId: "01JE0FFER0000000000000000A", state: "checking", problem: null })
      },
      STILL_CHECKED
    ]
  ])("answers conflict before it looks at a slot, for an account that %s", async (_what, stand, words) => {
    const bench = openBench()
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, source: "meeting" })
    const { secrets, candidates, peer, told, wakes } = await serving(bench)
    stand(bench.db, candidates)
    const standings = [...candidates]

    const refusal = await peer.request(1, "sources.replaceCredential", OFFER)

    expect(refusal).toEqual(errorOf(1, "conflict", words))
    expect([held(secrets), [...candidates], rows(bench.db, "job"), await told(), wakes()]).toEqual([[], standings, [], [], 0])
  })

  test("leaves nothing of an offer whose check could not be queued, and tells nobody of it", async () => {
    const { bench, secrets, candidates, peer, listed, told, wakes, wiring } = await servingChecked()
    bench.db.exec("CREATE TRIGGER refuse_job BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    const before = [rows(bench.db, "source_account"), [...bench.logger.records]]

    const refusal = await peer.request(1, "sources.replaceCredential", OFFER)

    expect(refusal).toEqual(errorOf(1, "internal", "sources.replaceCredential failed inside the core"))
    // An offer that is marked as being checked with no check queued would be in the way of every later one.
    expect([held(secrets), [...candidates], rows(bench.db, "job")]).toEqual([[OWN_HELD], [], []])
    expect((await listed(OWN))?.candidate).toBeNull()
    expect([rows(bench.db, "source_account"), bench.logger.records]).toEqual(before)
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
  })
})

describe("each method answers as the account stands", () => {
  // The table by its cells: each method beside each way an account can stand, and the words it is refused in there, if it is.
  const CELLS = NAMING_AN_ACCOUNT.flatMap(([method, params, conflicts]) =>
    STANDINGS.map((standing) => ({ method, params, standing, as: STANDS[standing].as, conflict: conflicts[standing] }))
  )

  /** The methods over a bench whose own account stands that way, with no secret held. */
  async function servingAs(standing: Standing) {
    const bench = openBench()
    insertManagedAccount(bench.db, OWN_ACCOUNT)
    STANDS[standing].stand(bench.db)
    return serving(bench)
  }

  test("has a cell for each of the ten methods in each of the four ways, fifteen of them a conflict", () => {
    expect(CELLS).toHaveLength(10 * 4)
    expect(CELLS.filter((cell) => cell.conflict !== undefined)).toHaveLength(15)
  })

  test.each(CELLS.filter((cell) => cell.conflict === undefined))("$method is answered for an account that is $as", async (cell) => {
    const { peer, wiring } = await servingAs(cell.standing)

    const answer = await peer.request(1, cell.method, cell.params(OWN))

    // With nothing, but for an offer: that is answered with the id it goes by.
    const offer = cell.method === "sources.replaceCredential" ? { offerId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) } : {}
    expect(answer).toEqual(successOf(1, offer))
    // What a method tells the rest of the core is the same however the account stands. The two calls that are answered and change
    // nothing tell it nothing: the pause of an account that rests already, and the resume of one that is read.
    const changesNothing =
      (cell.method === "sources.pause" && cell.standing === "paused") || (cell.method === "sources.resume" && cell.standing === "connected")
    expect(wiring().map(([what]) => what)).toEqual(changesNothing ? [] : (TOLD_BY[cell.method] ?? []))
  })

  test.each(CELLS.filter((cell) => cell.conflict !== undefined))(
    "$method answers conflict for an account that is $as, and changes and tells nothing",
    async (cell) => {
      const { bench, secrets, peer, told, wakes, wiring } = await servingAs(cell.standing)
      const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]

      const refusal = await peer.request(1, cell.method, cell.params(OWN))

      expect(refusal).toEqual(errorOf(1, "conflict", cell.conflict ?? ""))
      expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
      expect([secrets.names(), bench.logger.records, await told(), wakes(), wiring()]).toEqual([[], [], [], 0, []])
    }
  )
})

describe("an account of Google", () => {
  const CALENDAR_ONLY =
    "a Google account reads its calendar while the brief or the cue is on: it has nothing to choose, pause, read again or replace"
  const MAYA_AT_GOOGLE: AccountIdentity = { ref: "google:user:104912385077395625517", name: "maya.okafor@example.com" }
  /** What Google's check answers of a grant it takes, with the calendar's scope: nothing is wrong, and nothing can be chosen. */
  const GRANTED: CheckAnswer = { problem: null, missing: [], containers: [], expiresAt: null }
  // The methods that choose what an account reads, rest it, read or sweep it now, let a held sweep go on or offer another credential
  // for it, each with a call that an account of Linear standing as the Google one does is answered for, but for the confirmation.
  const STEERING: [method: MethodName, params: (source: "google" | "linear") => unknown][] = [
    ["sources.configure", () => ({ accountId: OWN, containers: [], since: null })],
    ["sources.pause", () => ({ accountId: OWN })],
    ["sources.resume", () => ({ accountId: OWN })],
    ["sources.syncNow", () => ({ accountId: OWN })],
    ["sources.sweepNow", () => ({ accountId: OWN })],
    ["sources.confirmSweep", () => ({ accountId: OWN, stream: "issues", at: afterMs(0) })],
    [
      "sources.replaceCredential",
      (source) => ({ accountId: OWN, secrets: source === "google" ? { refreshToken: OTHER_TOKEN } : { apiKey: OTHER_TOKEN } })
    ]
  ]
  // A Google account as its sign-in and first check leave it, and the same marked set up in the store as no method marks one:
  // there each of these methods would be taken but for the source.
  const CELLS = STEERING.flatMap(([method, params]) =>
    [false, true].map((setUp) => ({ method, params, setUp, as: setUp ? "marked set up in the store" : "as its first check leaves it" }))
  )

  /** The methods over a bench whose own account is of `source`, holds its secrets and has passed a check that named who it acts as. */
  async function servingAccountOf(source: "google" | "linear", { setUp }: { setUp: boolean }) {
    const bench = openBench()
    const google = source === "google"
    insertManagedAccount(bench.db, { ...OWN_ACCOUNT, source })
    saveCheckAnswer(bench.db, OWN, { at: at(1), identity: google ? MAYA_AT_GOOGLE : MAYA, answer: google ? GRANTED : OFFERED })
    if (setUp) saveAccountConfig(bench.db, OWN, { containers: [], since: null, options: {} }, [])
    const bySlot = google
      ? { clientId: "made-up-client.apps.googleusercontent.com", clientSecret: "made-up-secret", refreshToken: TOKEN }
      : { apiKey: TOKEN }
    const secrets = memorySecrets(Object.fromEntries(Object.entries(bySlot).map(([slot, value]) => [`source.${OWN}.${slot}`, value])))
    return serving(bench, { secrets })
  }

  test.each(CELLS)(
    "$method answers conflict for a Google account $as, and changes and tells nothing",
    async ({ method, params, setUp }) => {
      const { bench, secrets, candidates, peer, listed, told, wakes, wiring } = await servingAccountOf("google", { setUp })
      const listing = await listed(OWN)
      const before = [listing, rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets)]

      const refusal = await peer.request(1, method, params("google"))

      expect(listing).toMatchObject({ status: "connected", configured: setUp, identity: MAYA_AT_GOOGLE, candidate: null })
      expect(listing?.secrets).toEqual([
        { slot: "clientId", held: true },
        { slot: "clientSecret", held: true },
        { slot: "refreshToken", held: true }
      ])
      expect(refusal).toEqual(errorOf(1, "conflict", CALENDAR_ONLY))
      expect([await listed(OWN), rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets)]).toEqual(before)
      expect([[...candidates], bench.logger.records, await told(), wakes(), wiring()]).toEqual([[], [], [], 0, []])
    }
  )

  test.each(STEERING.filter(([method]) => method !== "sources.confirmSweep"))(
    "%s is answered for an account of Linear that stands as the Google one does once marked set up",
    async (method, params) => {
      const { peer, wiring } = await servingAccountOf("linear", { setUp: true })

      const answer = await peer.request(1, method, params("linear"))

      const offer = method === "sources.replaceCredential" ? { offerId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/) } : {}
      expect(answer).toEqual(successOf(1, offer))
      // As for the cells above: the resume of an account that is read changes nothing, and tells nothing.
      expect(wiring().map(([what]) => what)).toEqual(method === "sources.resume" ? [] : (TOLD_BY[method] ?? []))
    }
  )

  test("sources.confirmSweep is refused for that account of Linear because no sweep of it waits, not for its source", async () => {
    const { peer, told, wakes } = await servingAccountOf("linear", { setUp: true })

    const refusal = await peer.request(1, "sources.confirmSweep", { accountId: OWN, stream: "issues", at: afterMs(0) })

    // So the Google account's refusal is its source's, and not that of a sweep it reads no stream for.
    expect(refusal).toEqual(errorOf(1, "conflict", NO_SWEEP_WAITS))
    expect([await told(), wakes()]).toEqual([[], 0])
  })
})

describe("a call whose writes cannot be committed", () => {
  /**
   * Has the database refuse the end of every transaction that writes an account: each statement of it is taken, and the
   * refusal comes when it is committed, for a row its trigger wrote that names an account nobody has.
   */
  function refuseCommits({ db }: Bench): void {
    db.exec(
      `CREATE TABLE stray (account_id TEXT REFERENCES source_account(id) DEFERRABLE INITIALLY DEFERRED);
       CREATE TRIGGER leave_stray AFTER UPDATE ON source_account BEGIN INSERT INTO stray VALUES ('an account nobody has'); END`
    )
  }

  test.each<[MethodName, object]>([
    ["sources.configure", { containers: ["issues", "comments"], since: null }],
    ["sources.pause", {}],
    ["sources.remove", {}]
  ])("%s calls nothing off and tells nobody: the account, its jobs and its secrets are as they were", async (method, more) => {
    const { bench, secrets, peer, told, wakes, wiring } = await servingChecked()
    await choose(peer, ["issues"])
    refuseCommits(bench)
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets)]
    await told()
    wakes()
    wiring()

    const refusal = await peer.request(1, method, { accountId: OWN, ...more })

    expect(refusal).toEqual(errorOf(1, "internal", `${method} failed inside the core`))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job"), held(secrets)]).toEqual(before)
    // A read or a check that is under way goes on: what would have ended it was never stored.
    expect([await told(), wakes(), wiring()]).toEqual([[], 0, []])
  })
})

describe("an account's three kinds of state", () => {
  test("an account moves through each of its states, and each move is told by whoever made it", async () => {
    const { bench, tracker, peer, listed, told, check } = await servingHeld()
    const passed = { ...OFFERED, containers: OFFERED.containers.slice(0, 1) }
    /** Calls a method for the core's own account, and fails the test unless the call is answered. */
    async function call(method: MethodName, more: object = {}): Promise<void> {
      expect(await peer.request(method, method, { accountId: OWN, ...more })).toEqual(successOf(method, {}))
    }
    /** The three things that change apart, as the listing has them now, and who was told since the last look. */
    async function standing() {
      const account = await listed(OWN)
      return { status: account?.status, configured: account?.configured, check: account?.check, told: await told() }
    }

    const connected = await standing()
    tracker.checking({ fail: new UnavailableError() })
    await call("sources.check")
    const asked = await told()
    await check()
    const unmade = await standing()
    bench.clock.advance(MINUTE)
    await call("sources.check")
    await check()
    const checked = await standing()
    await call("sources.configure", { containers: ["issues"], since: null })
    const setUp = await standing()
    await call("sources.pause")
    const paused = await standing()
    bench.clock.advance(MINUTE)
    tracker.checks({ ...REFUSAL, identity: null })
    await call("sources.check")
    await check()
    const refused = await standing()
    await call("sources.resume")
    const resumed = await standing()
    bench.clock.advance(MINUTE)
    tracker.checks((_held, passing) => passing)
    await call("sources.check")
    await check()

    expect(connected).toEqual({ status: "connected", configured: false, check: null, told: [] })
    // A check that was asked for is told twice: by the call, since one is then under way, and by the job as it ends.
    expect(asked).toEqual([[OWN]])
    expect(unmade).toEqual({ ...connected, check: { at: at(0), error: "unavailable", answer: null }, told: [[OWN]] })
    expect(checked).toEqual({ ...connected, check: { at: at(1), error: null, answer: passed }, told: [[OWN], [OWN]] })
    expect(setUp).toEqual({ ...checked, configured: true, told: [[OWN]] })
    expect(paused).toEqual({ ...setUp, status: "paused" })
    // A pause stops reading and no check: the account rests, and its source's refusal is stored all the same.
    expect(refused).toEqual({ ...paused, check: { at: at(2), error: null, answer: REFUSAL }, told: [[OWN], [OWN]] })
    expect(resumed).toEqual({ ...refused, status: "connected", told: [[OWN]] })
    expect(await standing()).toEqual({ ...resumed, check: { at: at(3), error: null, answer: passed }, told: [[OWN], [OWN]] })
  })
})

describe.each(NAMING_AN_ACCOUNT)("%s", (method, params) => {
  test.each(UNOWNED)("answers not_found for %s, and changes and tells nothing", async (_kind, stored) => {
    const { bench, tracker, secrets, candidates, peer, told, wakes, wiring } = await serving()
    const accountId = stored(bench)
    const before = [rows(bench.db, "source_account"), rows(bench.db, "job")]

    const refusal = await peer.request(1, method, params(accountId))

    expect(refusal).toEqual(errorOf(1, "not_found", NOT_THE_CORES))
    expect([rows(bench.db, "source_account"), rows(bench.db, "job")]).toEqual(before)
    expect([secrets.names(), [...candidates], bench.logger.records, await told()]).toEqual([[], [], [], []])
    // Nothing was built to ask its source, the background work was left to rest, and the rest of the core was told nothing.
    expect([tracker.builds, wakes(), wiring()]).toEqual([[], 0, []])
  })
})
