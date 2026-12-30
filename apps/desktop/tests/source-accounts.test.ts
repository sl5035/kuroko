import fs from "node:fs"
import path from "node:path"
import { ScriptedSource } from "@kuroko/core/testing"
import {
  buildNotification,
  buildSuccessResponse,
  createClient,
  RpcError,
  SOURCE_SECRET_SLOTS,
  sourceSecretName,
  type Client,
  type MethodName
} from "@kuroko/protocol"
import { describe, expect, it, onTestFinished } from "vitest"
import { sourceRequests } from "../src/main/bridge/sources"
import { sourceAccounts } from "../src/main/sources/accounts"
import { fileVaultNotice, type FileVaultState } from "../src/main/sources/fileVault"
import { handOverKeys } from "../src/main/vault/handOver"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault, VaultError } from "../src/main/vault/vault"
import { accountControls, afterReply, typedSecrets } from "../src/renderer/lib/sources"
import type { CoreState, CoreStateReason } from "../src/shared/types"
import { manualTimers } from "./manualTimers"
import { ownTempHome, ownTestCore } from "./ownTestCore"
import { connectedAgain, listed, noting, standInStorage, withAccount, type Account } from "./vaultAndCore"

const TOKEN = "made-up-token-of-a-source-account"
const OTHER_TOKEN = "made-up-token-of-another-account"
const OPENAI_KEY = "sk-made-up-openai-key-saved-over-a-file"
const LABEL = "Made-up label of an account"
/** The id of an account that no core of these tests lists, and the name a secret of it is sealed under. */
const GONE_ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ0"
const GONE = sourceSecretName(GONE_ACCOUNT, "token")
/** What a refusal or a failure says that no log line may repeat. */
const QUOTING = `made-up message that quotes ${LABEL} and ${TOKEN}`
const SUBSCRIPTION = ["events.subscribe", { topics: ["sources.changed"] }]
const LISTING = ["sources.list", {}]
/** The vault's words for a credential the Keychain would not seal. */
const NOT_SEALED = /^The credential was not saved: .*Keychain.*then try again\.$/

type Listener = (state: CoreState, reason: CoreStateReason) => void

/**
 * The core's supervisor, as much as the accounts use: the connection the test gives it, and its listeners, told in the order they came.
 * It has one connection at a time, as the supervisor has: closed as the next becomes ready, and still open once it was asked to stop.
 */
function supervised() {
  const listeners: Listener[] = []
  const core = { client: null as Client | null, onChange: (listener: Listener): void => void listeners.push(listener) }
  const tell = (client: Client | null, state: CoreState, reason: CoreStateReason): void => {
    core.client = client
    for (const listener of listeners) listener(state, reason)
  }
  return {
    core,
    ready(client: Client): void {
      if (core.client !== client) core.client?.close()
      tell(client, "ready", "connected")
    },
    stopped: (): void => tell(null, "stopped", "stop_requested"),
    /** The core's process went, and another is waited for: the supervisor has no connection until that one is ready. */
    restarting: (): void => tell(null, "restarting", "process_exited"),
    /** The core's process went once too often, and the supervisor starts no other. */
    failed: (): void => tell(null, "failed", "too_many_exits")
  }
}

/** What the vault, the hand-over and the accounts write to the log, each line with its level first. */
function collectingLogger() {
  const logged: unknown[][] = []
  const line =
    (level: string) =>
    (...said: unknown[]): void =>
      void logged.push([level, ...said])
  return { logged, logger: { info: line("info"), warn: line("warn"), error: line("error") } }
}

/** FileVault as macOS tells it on a Mac where it is on. */
const fileVaultOn = (): Promise<FileVaultState> => Promise.resolve("on")

/**
 * The shell's part in the accounts of sources, set up in the shell's own order: a vault on a file of the test's own, the
 * hand-over of what it holds, and the accounts. `handOver: false` leaves the hand-over out: a core is then handed nothing.
 */
function shell({ handOver = true, supervisor = supervised(), fileVaultState = fileVaultOn } = {}) {
  const storage = standInStorage()
  const { logged, logger } = collectingLogger()
  const file = path.join(ownTempHome().home, "vault.json")
  const vault = new Vault(file, { box: keychainBox(storage), logger })
  const timers = manualTimers()
  if (handOver) handOverKeys({ vault, core: supervisor.core, logger })
  const accounts = sourceAccounts({ vault, core: supervisor.core, setTimer: timers.setTimer, logger, fileVaultState })
  return { ...supervisor, accounts, vault, file, storage, logged, timers }
}

/** A connection of the shell's own to a core, as its supervisor has one while the core is ready, which notes each call made on it. */
async function connectionTo(home: string) {
  return noting(await connectedAgain(home))
}

/**
 * A connection that can refuse a call itself, as a core would: `refuse(method, error)` has the next call of that method
 * rejected with the error, once, and every other call is passed on.
 */
function refusing(client: Client) {
  const due = new Map<string, Error>()
  const wrapped: Client = {
    ...client,
    call(method, params, options) {
      const error = due.get(method)
      if (error === undefined) return client.call(method, params, options)
      due.delete(method)
      return Promise.reject(error)
    },
    // A subscription is a call the client makes itself, and goes the way of every other here.
    subscribe: async (topics) => void (await wrapped.call("events.subscribe", { topics }))
  }
  return { client: wrapped, refuse: (method: MethodName, error: Error): void => void due.set(method, error) }
}

/**
 * The protocol's own client on a connection whose other end is the test. Nothing is answered there by itself, as a core that
 * is suspended or stuck answers nothing: the test answers a request, and tells of a change, as a core would.
 */
function scriptedConnection() {
  const requests: Array<{ id: number; method: string }> = []
  let hear = (_message: string): void => {}
  const client = createClient({
    send: (message) => void requests.push(JSON.parse(String(message)) as { id: number; method: string }),
    close: () => {},
    onMessage: (fn) => void (hear = fn),
    onClose: () => {}
  })
  const answer = (nth: number, result: unknown): void => hear(JSON.stringify(buildSuccessResponse(requests[nth].id, result)))
  return {
    client,
    /** The methods the client has asked for, oldest first. */
    asked: (): string[] => requests.map(({ method }) => method),
    /** Answers the request that was made as the nth, counted from 0, with what a core would say to it. */
    answer,
    /** Answers the request that was made as the nth with no account listed. */
    listNone: (nth: number): void => answer(nth, { accounts: [] }),
    /** Answers the request that was made as the nth with nothing more than that it was done. */
    done: (nth: number): void => answer(nth, {}),
    /** Tells of a change of an account, as the core does of each. */
    changed: (): void => hear(JSON.stringify(buildNotification("sources.changed", { accountIds: [GONE_ACCOUNT] })))
  }
}

/**
 * A connection that keeps back the answer to each call of one method until the test lets go, as a core does that is slow to
 * answer. The call itself goes on at once, so the core has done what was asked long before the answer is in.
 */
function holding(client: Client, held: MethodName) {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const wrapped: Client = {
    ...client,
    call(method, params, options) {
      const answer = client.call(method, params, options)
      return method === held ? gate.then(() => answer) : answer
    }
  }
  return { client: wrapped, release: (): void => release() }
}

/** A connection that keeps the signal each call was handed, by the call's method, and passes every call on. */
function signalled(client: Client) {
  const signals: Array<[MethodName, AbortSignal | undefined]> = []
  const wrapped: Client = {
    ...client,
    call(method, params, options) {
      signals.push([method, options?.signal])
      return client.call(method, params, options)
    }
  }
  return { client: wrapped, signals }
}

/** An account as a core lists one it runs that was never set up and of which it holds no secret. */
function neverSetUp(accountId: string): Account {
  return {
    accountId,
    source: "fixture",
    label: "fixture",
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
    streams: [],
    reading: null,
    preparing: null,
    events: 0,
    chunks: 0,
    failures: 0
  }
}

/** The accounts a core lists. It answers after everything sent to it before on the same connection. */
async function accountsOf(client: Pick<Client, "call">): Promise<Account[]> {
  return (await client.call("sources.list", {})).accounts
}

/** Sets an account up over a connection: its secret, a check that passes, and nothing chosen to read. */
async function setUp(client: Client, accountId: string): Promise<void> {
  await client.subscribe(["sources.changed"])
  await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
  await client.call("sources.check", { accountId })
  await listed(client, (accounts) => accounts.some((account) => account.accountId === accountId && !account.checking))
  await client.call("sources.configure", { accountId, containers: [], since: null })
}

/** One turn of the event loop: what a timer that ran has set off is over by then, where no core is asked. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** What an answer of the shell's, the lines it logged and the vault's file hold between them: no credential may be in it. */
function everythingSaid(reply: unknown, logged: unknown[][], file: string): string {
  return JSON.stringify([reply, logged, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null])
}

/** The calls made on a connection but for the listings, which follow the core's events in whatever number. */
function asked(connection: { calls: Array<[string, unknown]> }, from = 0): Array<[string, unknown]> {
  return connection.calls.slice(from).filter(([method]) => method !== "sources.list")
}

/** A core that reads a scripted source in the fixture's place and runs no account yet. */
async function emptyCore() {
  const tracker = new ScriptedSource()
  const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
  return { client, home }
}

/** That core with the shell beside it, whose connection to it was made ready and has nothing more under way. */
async function readyShell({ fileVaultState = fileVaultOn } = {}) {
  const { client, home } = await emptyCore()
  const made = shell({ fileVaultState })
  const connection = await connectionTo(home)
  made.ready(connection.client)
  await connection.quiet()
  return { ...made, client, home, connection }
}

// A whole core on a folder of the test's own, which reads a scripted source in the fixture's place. Its accounts are made
// over the test's own connection, as the command line makes them beside the app, and the shell has another.
describe("the shell, keeping the vault and the core's accounts in step", () => {
  it("loses the account that was never set up and has no entry in the vault, once a core is ready", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, vault, logged } = shell()
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toEqual([])
    // One look removed it, and the look its removal's event asked for found nothing more to do.
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING])
    expect(logged).toEqual([["info", "sources", "account without a credential removed", { accountId }]])
    expect(vault.held()).toEqual([])
  })

  it("keeps that account when the vault holds an entry for it that the Keychain will not open", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, vault, storage, logged } = shell()
    await vault.set(name, TOKEN)
    storage.opens = false
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([{ accountId, configured: false, secrets: [{ slot: "token", held: false }] }])
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(vault.held()).toEqual([name])
    // The hand-over found that the entry does not open, and nothing else was said.
    expect(logged).toEqual([["warn", "vault", "key not opened", { name }]])
  })

  it("keeps every account while the vault's file cannot be read, and drops nothing", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, file, logged } = shell()
    // A file whose entries are whole beside a value of a later build's: one of them is of an account that is gone.
    const unreadable = JSON.stringify({ [GONE]: "enc:Z29uZQ==", "later.setting": 5 })
    fs.writeFileSync(file, unreadable)
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([{ accountId }])
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(fs.readFileSync(file, "utf8")).toBe(unreadable)
    // Whoever asked the vault what its file holds was told that it cannot be read, and the accounts said nothing.
    expect(logged).toContainEqual(["warn", "vault", "file not read", { error: "not_a_vault" }])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([])
  })

  // On the core it was set up on, the account's secret alone would keep it: the core that is started in its place holds none.
  it("keeps an account that is set up, whatever the vault holds", async () => {
    const tracker = new ScriptedSource()
    const temp = ownTempHome()
    const first = await ownTestCore({ devMethods: true, connectors: tracker.registry }, temp)
    const { accountId } = await first.client.call("sources.connect", { source: "fixture" })
    await setUp(first.client, accountId)
    first.client.close()
    await first.core.stop()
    const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry }, temp)
    const { ready, vault, logged } = shell()
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([{ accountId, configured: true, secrets: [{ slot: "token", held: false }] }])
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(vault.held()).toEqual([])
    expect(logged).toEqual([])
  })

  // A folder's source keeps no secret: such an account has no credential to want, however it was made.
  it("keeps a folder's account that was never set up, once a core is ready", async () => {
    const { client, home } = await emptyCore()
    const folder = ownTempHome().home
    const { accountId } = await client.call("sources.connect", { source: "localfs", options: { path: folder } })
    const { ready, vault, logged } = shell()
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([{ accountId, source: "localfs", configured: false, secrets: [] }])
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(vault.held()).toEqual([])
    expect(logged).toEqual([])
  })

  it("keeps an account whose secret the core holds, as one the command line connected has", async () => {
    const { client, home, accountId } = await withAccount()
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    const { ready, vault, logged } = shell()
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([{ accountId, configured: false, secrets: [{ slot: "token", held: true }] }])
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(vault.held()).toEqual([])
    expect(logged).toEqual([])
  })

  it("drops the vault's entry for an account that is gone, once a core is ready", async () => {
    const { client, home, accountId, name } = await withAccount()
    const staying = await client.call("sources.connect", { source: "fixture" })
    const { ready, vault, logged } = shell()
    await vault.set(name, TOKEN)
    await vault.set(sourceSecretName(staying.accountId, "token"), OTHER_TOKEN)
    await client.call("sources.remove", { accountId })
    const connection = await connectionTo(home)

    ready(connection.client)
    await connection.quiet()

    // The entry of the account that is listed stays, and opens as it did.
    expect(vault.held()).toEqual([sourceSecretName(staying.accountId, "token")])
    expect(await vault.open(sourceSecretName(staying.accountId, "token"))).toBe(OTHER_TOKEN)
    // The hand-over had opened the other for a core that knows its account no more: that refusal is all that was said.
    expect(logged).toEqual([["warn", "vault", "key not handed over", { name, error: "not_found" }]])
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  it("drops it at the event when an account is removed while the core is ready", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, vault, logged } = shell()
    await vault.set(name, TOKEN)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    expect(vault.held()).toEqual([name])

    await client.call("sources.remove", { accountId })
    await connection.quiet()

    expect(vault.held()).toEqual([])
    expect(logged).toEqual([])
  })

  it("removes for want of a credential once for a connection: an account that is connected later on it stays", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, logged } = shell()
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])

    const later = await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    expect(await accountsOf(client)).toMatchObject([
      { accountId: later.accountId, configured: false, secrets: [{ slot: "token", held: false }] }
    ])
    // The event of the later one had its accounts read once more, and nothing was asked for after that.
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING, LISTING])
    expect(logged).toEqual([["info", "sources", "account without a credential removed", { accountId }]])
  })

  it("asks again 5,000 ms after the listing could not be read: not at 4,999", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, timers, logged } = shell()
    const core = refusing(await connectedAgain(home))
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    expect(logged).toEqual([["warn", "sources", "accounts not read", { code: "internal" }]])

    timers.advance(4_999)
    await connection.quiet()
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(await accountsOf(client)).toMatchObject([{ accountId }])

    timers.advance(1)
    await connection.quiet()
    // The look that was owed to the connection is made then: the account that never had a credential goes with it.
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, LISTING, ["sources.remove", { accountId }], LISTING])
    expect(await accountsOf(client)).toEqual([])
    expect(timers.pending()).toBe(0)
  })

  it("asks again at once when the core tells of a change before the 5,000 ms are over, and not once more when they are", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, timers } = shell()
    const core = refusing(await connectedAgain(home))
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    expect(timers.pending()).toBe(1)

    // A secret the core is handed is a change it tells of, and one for which the account is kept.
    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await connection.quiet()
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, LISTING])
    expect(timers.pending()).toBe(0)

    timers.advance(5_000)
    await connection.quiet()
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, LISTING])
  })

  it("does not ask again by itself when the listing could not be read after the connection's first look", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, timers, logged } = shell()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    const removed = [SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING]
    expect(connection.calls).toEqual(removed)
    core.refuse("sources.list", new RpcError("internal", QUOTING))

    const later = await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    expect(connection.calls).toEqual([...removed, LISTING])
    expect(logged.at(-1)).toEqual(["warn", "sources", "accounts not read", { code: "internal" }])
    expect(timers.pending()).toBe(0)
    // Nothing waited on that look: the next change the core tells of has the accounts read.
    await client.call("sources.setSecret", { accountId: later.accountId, slot: "token", value: TOKEN })
    await connection.quiet()
    expect(connection.calls).toEqual([...removed, LISTING, LISTING])
    expect(logged).toHaveLength(2)
  })

  it("gives a call up after 15,000 ms: not at 14,999", async () => {
    const { ready, timers, logged } = shell()
    ready(scriptedConnection().client)

    timers.advance(14_999)
    await turn()
    expect(logged).toEqual([])

    timers.advance(1)
    await turn()
    expect(logged).toEqual([
      ["warn", "sources", "call not answered", { method: "sources.list", waitedMs: 15_000 }],
      ["warn", "sources", "accounts not read", { code: "unavailable" }]
    ])
    // The call's own time is over, and what is left is the wait to ask for the accounts again.
    expect(timers.pending()).toBe(1)
  })

  // Left waiting there, the call would be held by the connection for as long as a core that says nothing stays connected.
  it("has the connection give the call up too after 15,000 ms: not at 14,999", async () => {
    const { ready, timers } = shell()
    const connection = signalled(scriptedConnection().client)
    ready(connection.client)
    const [[method, signal]] = connection.signals

    timers.advance(14_999)
    await turn()
    expect(method).toBe("sources.list")
    expect(signal?.aborted).toBe(false)

    timers.advance(1)
    await turn()
    expect(signal?.aborted).toBe(true)
  })

  // A supervisor that was asked to stop has let go of its connection, on which the core still answers until it has gone.
  it("acts on no answer of a connection the supervisor has let go of", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, stopped, vault, logged } = shell()
    await vault.set(GONE, TOKEN)
    const connection = await connectionTo(home)

    ready(connection.client)
    // Nothing was awaited: the accounts are asked for, and not yet answered.
    stopped()
    await connection.quiet()

    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(await accountsOf(client)).toMatchObject([{ accountId }])
    expect(vault.held()).toEqual([GONE])
    expect(logged).toEqual([])
  })

  it("looks at a connection the supervisor made while the accounts of the one before were being read", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, timers, logged } = shell()
    const first = await connectionTo(home)
    const second = await connectionTo(home)

    ready(first.client)
    // Nothing was awaited: the first connection is closed with its accounts asked for, as one is that was lost.
    ready(second.client)
    await first.quiet()
    await second.quiet()

    expect(first.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(second.calls).toEqual([SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING])
    expect(await accountsOf(client)).toEqual([])
    // The closed connection answered neither call. Of its listing nothing is said, and nothing waits to ask for it again.
    expect(logged).toEqual([
      ["warn", "sources", "events not subscribed to", { error: "unavailable" }],
      ["info", "sources", "account without a credential removed", { accountId }]
    ])
    expect(timers.pending()).toBe(0)
  })

  // A look asks the core for every account: changes told in one breath are answered by one look more, not by one each.
  it("looks once more after a look during which the core told of changes, however many, and never beside it", async () => {
    const { ready } = shell()
    const core = scriptedConnection()
    ready(core.client)
    expect(core.asked()).toEqual(["events.subscribe", "sources.list"])

    core.changed()
    core.changed()
    core.changed()
    expect(core.asked()).toEqual(["events.subscribe", "sources.list"])
    core.listNone(1)
    await turn()
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list"])

    core.listNone(2)
    await turn()
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list"])
  })

  it("looks at a core that was ready before the accounts were set up", async () => {
    const { client, home, accountId } = await withAccount()
    const supervisor = supervised()
    const connection = await connectionTo(home)
    supervisor.ready(connection.client)

    shell({ supervisor })
    await connection.quiet()

    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING])
    expect(await accountsOf(client)).toEqual([])
  })

  it("takes a connection for a new one once, however often the supervisor tells of it", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready } = shell()
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    const later = await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    ready(connection.client)
    await connection.quiet()

    // Neither subscribed on again nor looked at as a new one is: the account that was connected on it stays.
    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, ["sources.remove", { accountId }], LISTING, LISTING])
    expect(await accountsOf(client)).toMatchObject([{ accountId: later.accountId }])
  })

  it("logs ids, codes and waits alone", async () => {
    const tracker = new ScriptedSource()
    const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
    const { accountId } = await client.call("sources.connect", { source: "fixture", label: LABEL })
    // The accounts alone: a hand-over would have its own to say of the entry whose account is gone.
    const { ready, vault, file, timers, logged } = shell({ handOver: false })
    await vault.set(GONE, TOKEN)
    // A folder where the vault writes beside its file: no entry can be dropped from it.
    fs.mkdirSync(`${file}.tmp`)
    const core = refusing(await connectedAgain(home))
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    core.refuse("sources.remove", new RpcError("conflict", QUOTING))
    const first = noting(core.client)

    ready(first.client)
    await first.quiet()
    timers.advance(5_000)
    await first.quiet()
    const second = await connectionTo(home)
    ready(second.client)
    await second.quiet()
    ready(scriptedConnection().client)
    timers.advance(15_000)
    await turn()

    expect(await accountsOf(client)).toEqual([])
    expect(logged).toEqual([
      ["warn", "sources", "accounts not read", { code: "internal" }],
      ["warn", "sources", "credential not dropped", { name: GONE, error: "EISDIR" }],
      ["warn", "sources", "account without a credential not removed", { accountId, code: "conflict" }],
      // The next connection: the entry is tried again at each look, and the account once more.
      ["warn", "sources", "credential not dropped", { name: GONE, error: "EISDIR" }],
      ["info", "sources", "account without a credential removed", { accountId }],
      ["warn", "sources", "credential not dropped", { name: GONE, error: "EISDIR" }],
      // The last one answers nothing.
      ["warn", "sources", "call not answered", { method: "sources.list", waitedMs: 15_000 }],
      ["warn", "sources", "accounts not read", { code: "unavailable" }]
    ])
    const said = JSON.stringify(logged)
    expect(said).not.toContain(LABEL)
    expect(said).not.toContain(TOKEN)
  })

  it("names a failure the core has no code for by the error's name alone, and one of a subscription by its code", async () => {
    const { client, home, accountId } = await withAccount()
    const { ready, timers, logged } = shell()
    const core = refusing(await connectedAgain(home))
    core.refuse("sources.list", new TypeError(QUOTING))
    core.refuse("events.subscribe", new RpcError("unavailable", QUOTING))
    const connection = noting(core.client)

    ready(connection.client)
    await connection.quiet()

    expect(logged).toHaveLength(3)
    expect(logged).toEqual(
      expect.arrayContaining([
        ["warn", "sources", "events not subscribed to", { error: "unavailable" }],
        ["error", "sources", "call failed", { method: "sources.list", error: "TypeError" }],
        ["warn", "sources", "accounts not read", { code: "internal" }]
      ])
    )
    const said = JSON.stringify(logged)
    expect(said).not.toContain(LABEL)
    expect(said).not.toContain(TOKEN)
    // A call that failed so is one that was not answered: the look that is owed is made 5,000 ms later.
    timers.advance(5_000)
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(logged.at(-1)).toEqual(["info", "sources", "account without a credential removed", { accountId }])
  })

  // By design nothing fails in a look. What does all the same is logged, and thrown at nobody.
  it("logs a look that failed by the error's name, and makes the next look all the same", async () => {
    const { client, home, accountId } = await withAccount()
    const supervisor = supervised()
    const { logged, logger } = collectingLogger()
    let fails = true
    const vault = {
      held(): string[] {
        if (fails) throw new TypeError(QUOTING)
        return []
      },
      remove: (): void => {},
      removeAccount: (): string[] => [],
      set: (): Promise<void> => Promise.resolve()
    }
    sourceAccounts({ vault, core: supervisor.core, setTimer: manualTimers().setTimer, logger, fileVaultState: fileVaultOn })
    const connection = await connectionTo(home)
    supervisor.ready(connection.client)
    await connection.quiet()
    expect(logged).toEqual([["error", "sources", "accounts not looked at", { error: "TypeError" }]])
    fails = false

    await client.call("sources.setSecret", { accountId, slot: "token", value: TOKEN })
    await connection.quiet()

    expect(connection.calls).toEqual([SUBSCRIPTION, LISTING, LISTING])
    expect(logged).toHaveLength(1)
  })

  // The limit of what keeps an account: a key saved over a file that could not be read leaves a vault that can be, with no entry.
  it("loses the account that was never set up once a key was saved over a vault file that could not be read, and keeps the one that was set up", async () => {
    const { client, home, accountId, name } = await withAccount()
    await setUp(client, accountId)
    const never = await client.call("sources.connect", { source: "fixture" })
    // The accounts alone: with no hand-over the core holds no secret but the one this test sent it.
    const { ready, vault, file, logged } = shell({ handOver: false })
    await vault.set(name, TOKEN)
    await vault.set(sourceSecretName(never.accountId, "token"), OTHER_TOKEN)
    const readyAgain = async () => {
      const connection = await connectionTo(home)
      ready(connection.client)
      await connection.quiet()
      return connection
    }
    const listedIds = async (): Promise<string[]> => (await accountsOf(client)).map((account) => account.accountId)
    await readyAgain()
    expect(await listedIds()).toEqual([accountId, never.accountId])

    fs.writeFileSync(file, "not a vault")
    const second = await readyAgain()
    expect(await listedIds()).toEqual([accountId, never.accountId])
    expect(fs.readFileSync(file, "utf8")).toBe("not a vault")

    await vault.set("openai.apiKey", OPENAI_KEY)
    // Not on the connection whose first look found the file unreadable, whatever the core tells of on it.
    await client.call("sources.pause", { accountId })
    await second.quiet()
    expect(await listedIds()).toEqual([accountId, never.accountId])

    await readyAgain()
    expect(await listedIds()).toEqual([accountId])
    expect(vault.held()).toEqual(["openai.apiKey"])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["info", "sources", "account without a credential removed", { accountId: never.accountId }]
    ])
  })
})

// The shell asks the core first, and drops from the vault only what the core has let go of.
describe("an account of a source that the shell removes", () => {
  const UNAVAILABLE = { ok: false, error: { code: "unavailable" } }

  /** Puts an entry of an account under a later build's slot into the vault's file, and answers its name: this build cannot read it. */
  function withLaterSlot(file: string, accountId: string): string {
    const name = `source.${accountId}.newSlot`
    const sealed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>
    fs.writeFileSync(file, JSON.stringify({ ...sealed, [name]: "enc:bGF0ZXI=" }))
    return name
  }

  it("is gone from the core, and its credential from the vault, under a later build's slot too", async () => {
    const tracker = new ScriptedSource()
    const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
    const { accountId } = await client.call("sources.connect", { source: "fixture", label: LABEL })
    const name = sourceSecretName(accountId, "token")
    const { ready, accounts, vault, file, logged } = shell()
    await vault.set(name, TOKEN)
    withLaterSlot(file, accountId)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId, secrets: [{ slot: "token", held: true }] }])
    const before = connection.calls.length

    const reply = await accounts.remove({ accountId })

    expect(reply).toStrictEqual({ ok: true })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(vault.held()).toEqual([])
    // The core was asked once, and the look that its removal's event asked for found nothing left to drop.
    expect(connection.calls.slice(before)).toEqual([["sources.remove", { accountId }], LISTING])
    expect(logged).toEqual([["info", "sources", "account removed", { accountId }]])
    const said = JSON.stringify([reply, logged])
    expect(said).not.toContain(LABEL)
    expect(said).not.toContain(TOKEN)
  })

  // Not left to the look that follows: the core's event for a removal is no promise that one is heard.
  it("has its credential dropped as the core answers, before the core's accounts are read again", async () => {
    // The accounts alone, on a connection the test answers: a hand-over would ask it for more.
    const { ready, accounts, vault, file, logged } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    core.listNone(1)
    await turn()
    // Another account's credential and a key, which no look takes here: the core tells of nothing.
    const other = sourceSecretName("01JABCDEFGHJKMNPQRSTVWXYZ1", "token")
    await vault.set(GONE, TOKEN)
    await vault.set(other, OTHER_TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)
    withLaterSlot(file, GONE_ACCOUNT)
    const otherLater = withLaterSlot(file, "01JABCDEFGHJKMNPQRSTVWXYZ1")

    const removing = accounts.remove({ accountId: GONE_ACCOUNT })
    core.done(2)

    expect(await removing).toStrictEqual({ ok: true })
    expect(vault.held()).toEqual([other, "openai.apiKey", otherLater])
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.remove"])
    expect(logged).toEqual([["info", "sources", "account removed", { accountId: GONE_ACCOUNT }]])
  })

  it("drops nothing when the core refuses, and answers with the core's code", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, accounts, vault, logged } = shell()
    await vault.set(name, TOKEN)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()

    // An id no account has: the core answers the same for an account that is gone and for one it does not run.
    expect(await accounts.remove({ accountId: GONE_ACCOUNT })).toStrictEqual({ ok: false, error: { code: "not_found" } })

    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId }])
    expect(vault.held()).toEqual([name])
    expect(logged).toEqual([])
  })

  // The core's own words for a refusal are a developer's: a window gets the code, and the key of the words to show.
  it("keeps the credential of an account the core would not remove, and answers with the code and the key of its words alone", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, accounts, vault, logged } = shell()
    await vault.set(name, TOKEN)
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    core.refuse("sources.remove", new RpcError("conflict", QUOTING, { messageKey: "sources.madeUp" }))

    const reply = await accounts.remove({ accountId })

    expect(reply).toStrictEqual({ ok: false, error: { code: "conflict", messageKey: "sources.madeUp" } })
    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId, secrets: [{ slot: "token", held: true }] }])
    expect(vault.held()).toEqual([name])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  it("answers unavailable while no core is ready, and drops nothing", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, stopped, accounts, vault, logged } = shell()
    await vault.set(name, TOKEN)

    expect(await accounts.remove({ accountId })).toStrictEqual(UNAVAILABLE)

    // Nor on a connection the supervisor has let go of, on which the core still answers.
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    stopped()
    expect(await accounts.remove({ accountId })).toStrictEqual(UNAVAILABLE)
    await connection.quiet()
    expect(connection.calls.map(([method]) => method)).not.toContain("sources.remove")
    expect(await accountsOf(client)).toMatchObject([{ accountId }])
    expect(vault.held()).toEqual([name])
    expect(logged).toEqual([])
  })

  it("gives the call up after 15,000 ms as unavailable: not at 14,999", async () => {
    // The accounts alone, on a connection that answers nothing by itself: a hand-over would ask it for more.
    const { ready, accounts, vault, timers, logged } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    core.listNone(1)
    await turn()
    await vault.set(GONE, TOKEN)
    let reply: unknown
    void accounts.remove({ accountId: GONE_ACCOUNT }).then((answered) => (reply = answered))
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.remove"])

    timers.advance(14_999)
    await turn()
    expect(reply).toBeUndefined()

    timers.advance(1)
    await turn()
    expect(reply).toStrictEqual(UNAVAILABLE)
    expect(logged).toEqual([["warn", "sources", "call not answered", { method: "sources.remove", waitedMs: 15_000 }]])
    // Whether the core removed it is not known here: the entry goes once the core's accounts are seen to lack the account.
    expect(vault.held()).toEqual([GONE])
    expect(timers.pending()).toBe(0)
  })

  it("answers done when the vault cannot write, logs the drop by the file system's code, and the next look drops the entry", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, accounts, vault, file, logged } = shell()
    await vault.set(name, TOKEN)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    // A folder where the vault writes beside its file: no entry can be dropped from it.
    fs.mkdirSync(`${file}.tmp`)

    expect(await accounts.remove({ accountId })).toStrictEqual({ ok: true })

    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(vault.held()).toEqual([name])
    // Tried as the core answered, for the account's every entry at once, and once more by name in the look the removal's event asked for.
    expect(logged).toEqual([
      ["warn", "sources", "credential not dropped", { accountId, error: "EISDIR" }],
      ["info", "sources", "account removed", { accountId }],
      ["warn", "sources", "credential not dropped", { name, error: "EISDIR" }]
    ])

    fs.rmdirSync(`${file}.tmp`)
    // Any change the core tells of has its accounts looked at again.
    await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    expect(vault.held()).toEqual([])
    expect(logged).toHaveLength(3)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  it("is removed while the vault's file cannot be read, which keeps its credential, as the log says, until a look can read the file", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, accounts, vault, file, logged } = shell()
    // A file whose entry for the account is whole, beside a value of a later build's.
    const unreadable = JSON.stringify({ [name]: "enc:Z29uZQ==", "later.setting": 5 })
    fs.writeFileSync(file, unreadable)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()

    expect(await accounts.remove({ accountId })).toStrictEqual({ ok: true })

    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(unreadable)
    // The vault says that its file cannot be read, and the accounts say whose credential stays in it.
    expect(logged).toContainEqual(["warn", "vault", "file not read", { error: "not_a_vault" }])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "credential left in a file not read", { accountId }],
      ["info", "sources", "account removed", { accountId }]
    ])

    fs.writeFileSync(file, JSON.stringify({ [name]: "enc:Z29uZQ==" }))
    // Any change the core tells of has its accounts looked at again, with a file that can be read by then.
    await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    expect(vault.held()).toEqual([])
  })
})

// The core makes the account first, and the vault seals its credential then: one that cannot be sealed leaves no account.
describe("an account of a source that the shell connects", () => {
  const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/
  /** The accounts the shell had the core remove on a connection, oldest first. */
  const removedOn = (connection: { calls: Array<[string, unknown]> }): unknown[] =>
    connection.calls.filter(([method]) => method === "sources.remove").map(([, params]) => params)

  it("is made in the core, its credential sealed under the account's name and handed over, and no answer holds the credential", async () => {
    const { client, accounts, vault, file, logged, connection } = await readyShell()
    const before = connection.calls.length

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    // Noted as the shell answers: the secret is on its way to the core by then, so a check that is asked for next finds it there.
    const sent = asked(connection, before)

    const [{ accountId }] = await accountsOf(client)
    const name = sourceSecretName(accountId, "token")
    expect(accountId).toMatch(ID)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(sent).toStrictEqual([
      ["sources.connect", { source: "fixture" }],
      ["sources.setSecret", { accountId, slot: "token", value: TOKEN }]
    ])
    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([
      { accountId, managed: true, configured: false, secrets: [{ slot: "token", held: true }] }
    ])
    expect(vault.held()).toEqual([name])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection, before)).toHaveLength(2)
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "fixture" }]])
    expect(everythingSaid(reply, logged, file)).not.toContain(TOKEN)
  })

  it("carries the label to the core when one is given, and lets the core name the account when none is", async () => {
    const { client, accounts, logged, connection } = await readyShell()

    const named = await accounts.connect({ source: "fixture", label: LABEL, secrets: { token: TOKEN } })
    const unnamed = await accounts.connect({ source: "fixture", secrets: { token: OTHER_TOKEN } })

    await connection.quiet()
    const byLabel = new Map((await accountsOf(client)).map(({ accountId, label }) => [label, accountId]))
    expect(byLabel.size).toBe(2)
    expect(named).toStrictEqual({ ok: true, accountId: byLabel.get(LABEL) })
    // The core calls an account that is given no name after its source.
    expect(unnamed).toStrictEqual({ ok: true, accountId: byLabel.get("fixture") })
    expect(connection.calls.filter(([method]) => method === "sources.connect")).toStrictEqual([
      ["sources.connect", { source: "fixture", label: LABEL }],
      ["sources.connect", { source: "fixture" }]
    ])
    expect(JSON.stringify(logged)).not.toContain(LABEL)
  })

  // A folder's account is made with its path among its source's options, and the source keeps no secret.
  it("carries its source's own options to the core, and seals nothing for a source that keeps no secret", async () => {
    const { client, accounts, vault, file, logged, connection } = await readyShell()
    const folder = ownTempHome().home
    const before = connection.calls.length

    const reply = await accounts.connect({ source: "localfs", label: LABEL, secrets: {}, options: { path: folder } })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(asked(connection, before)).toStrictEqual([["sources.connect", { source: "localfs", label: LABEL, options: { path: folder } }]])
    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([
      { accountId, source: "localfs", label: LABEL, managed: true, configured: false, secrets: [] }
    ])
    expect(asked(connection, before)).toHaveLength(1)
    expect(vault.held()).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "localfs" }]])
  })

  it("is removed again when its credential cannot be sealed, and the window is told in the vault's words", async () => {
    const { client, accounts, vault, storage, file, logged, connection } = await readyShell()
    storage.seals = false

    const reply = await accounts.connect({ source: "fixture", label: LABEL, secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(removedOn(connection)).toHaveLength(1)
    expect(vault.held()).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    const said = everythingSaid(reply, logged, file)
    expect(said).not.toContain(TOKEN)
    expect(said).not.toContain(LABEL)
  })

  it("is removed again when the vault cannot write its file", async () => {
    const { client, accounts, vault, file, logged, connection } = await readyShell()
    // A folder where the vault writes beside its file.
    fs.mkdirSync(`${file}.tmp`)

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({
      ok: false,
      message: expect.stringMatching(/^The credential was not saved: .*data folder \(EISDIR\)\. .*then try again\.$/)
    })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(removedOn(connection)).toHaveLength(1)
    expect(vault.held()).toEqual([])
    expect(everythingSaid(reply, logged, file)).not.toContain(TOKEN)
  })

  it("leaves nothing of its credential beside the vault's file either, where what a write left there cannot be removed", async () => {
    const { client, accounts, vault, file, connection } = await readyShell()
    fs.writeFileSync(`${file}.tmp`, "")
    const folder = path.dirname(file)
    const mode = fs.statSync(folder).mode & 0o777
    onTestFinished(() => fs.chmodSync(folder, mode))
    // The folder takes no new name: what was left there can be written to, and neither renamed into place nor removed.
    fs.chmodSync(folder, 0o500)

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({
      ok: false,
      message: expect.stringMatching(/^The credential was not saved: .*data folder \(EACCES\)\. .*then try again\.$/)
    })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(vault.held()).toEqual([])
    expect(fs.readFileSync(`${file}.tmp`, "utf8")).toBe("")
  })

  it("leaves nothing sealed and no account when the core refuses", async () => {
    // A core that serves no development methods connects no source that exists for development.
    const tracker = new ScriptedSource()
    const { client, home } = await ownTestCore({ connectors: tracker.registry })
    const { ready, accounts, file, logged } = shell()
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({ ok: false, error: { code: "not_found" } })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(asked(connection)).toStrictEqual([SUBSCRIPTION, ["sources.connect", { source: "fixture" }]])
    expect(fs.existsSync(file)).toBe(false)
    expect(logged).toEqual([])
  })

  it("is not asked for while no core is ready", async () => {
    const { client, home } = await emptyCore()
    const { ready, stopped, accounts, file, logged } = shell()
    const UNAVAILABLE = { ok: false, error: { code: "unavailable" } }

    expect(await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })).toStrictEqual(UNAVAILABLE)

    // Nor on a connection the supervisor has let go of, on which the core still answers.
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()
    stopped()
    expect(await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })).toStrictEqual(UNAVAILABLE)
    await connection.quiet()
    expect(asked(connection)).toStrictEqual([SUBSCRIPTION])
    expect(await accountsOf(client)).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(logged).toEqual([])
  })

  it("is refused as invalid_params when the secrets are not one for each slot of the source", async () => {
    const { client, stopped, accounts, file, logged, connection } = await readyShell()
    const INVALID = { ok: false, error: { code: "invalid_params" } }
    const before = connection.calls.length

    expect(await accounts.connect({ source: "fixture", secrets: {} })).toStrictEqual(INVALID)
    // Past the compiler, as whatever a window sends is: a slot the source lacks, alone and beside its own.
    expect(await accounts.connect({ source: "fixture", secrets: { newSlot: TOKEN } as never })).toStrictEqual(INVALID)
    expect(await accounts.connect({ source: "fixture", secrets: { token: TOKEN, newSlot: OTHER_TOKEN } as never })).toStrictEqual(INVALID)
    // A slot that is named with nothing in it holds no secret.
    expect(await accounts.connect({ source: "fixture", secrets: { token: undefined } })).toStrictEqual(INVALID)

    expect(connection.calls.slice(before)).toEqual([])
    expect(await accountsOf(client)).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(logged).toEqual([])
    // What is no credential for the source is refused before the core is looked for.
    stopped()
    expect(await accounts.connect({ source: "fixture", secrets: {} })).toStrictEqual(INVALID)
  })

  it("is given up after 15,000 ms, and the account the core makes after all is removed", async () => {
    const { client, home } = await emptyCore()
    const { ready, accounts, vault, timers, logged } = shell()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.connect")
    ready(slow.client)
    await connection.quiet()
    let reply: unknown
    void accounts.connect({ source: "fixture", secrets: { token: TOKEN } }).then((answered) => (reply = answered))
    await connection.quiet()
    // The core made the account at once. Only its answer is on its way for longer than the shell waits.
    const [{ accountId }] = await accountsOf(client)

    timers.advance(14_999)
    await connection.quiet()
    expect(reply).toBeUndefined()

    timers.advance(1)
    await connection.quiet()
    expect(reply).toStrictEqual({ ok: false, error: { code: "unavailable" } })
    expect(logged).toEqual([["warn", "sources", "call not answered", { method: "sources.connect", waitedMs: 15_000 }]])
    expect(await accountsOf(client)).toMatchObject([{ accountId }])

    slow.release()
    await connection.quiet()
    // The window was told that no source was connected, so the account the answer names is removed.
    expect(await accountsOf(client)).toEqual([])
    expect(removedOn(connection)).toEqual([{ accountId }])
    expect(vault.held()).toEqual([])
    expect(logged.at(-1)).toEqual(["info", "sources", "account without a credential removed", { accountId }])
    expect(logged).toHaveLength(2)
    expect(timers.pending()).toBe(0)
  })

  // There the core answered at once and the answer was kept back on the way: here the core's answer itself comes late, which
  // the connection is still waiting for.
  it("is removed when the core's answer that it made the account comes after the 15,000 ms", async () => {
    const { ready, accounts, timers } = shell()
    const core = scriptedConnection()
    ready(core.client)
    core.listNone(1)
    await turn()
    const reply = accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    timers.advance(15_000)
    expect(await reply).toStrictEqual({ ok: false, error: { code: "unavailable" } })

    core.answer(2, { accountId: GONE_ACCOUNT })
    await turn()
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.connect", "sources.remove"])
  })

  // The look that is owed to a new connection finds the account with a credential nowhere: not set up, not held, not sealed.
  it("is kept when a core becomes ready again while its credential is being sealed", async () => {
    const { client, home, ready, accounts, vault, storage, logged } = await readyShell()
    const sealing = storage.holdSealOf(TOKEN)
    const connecting = accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    await sealing
    const second = await connectionTo(home)

    ready(second.client)
    await second.quiet()

    const [{ accountId }] = await accountsOf(client)
    expect(await accountsOf(client)).toMatchObject([{ accountId, configured: false, secrets: [{ slot: "token", held: false }] }])
    expect(second.calls).toEqual([SUBSCRIPTION, LISTING])
    expect(vault.held()).toEqual([])

    storage.release()
    expect(await connecting).toStrictEqual({ ok: true, accountId })
    await second.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId, secrets: [{ slot: "token", held: true }] }])
    expect(vault.held()).toEqual([sourceSecretName(accountId, "token")])
    expect(removedOn(second)).toEqual([])
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "fixture" }]])
  })

  // Asked on the connection the account was made on, which is closed by then, the removal would be answered by nobody.
  it("is removed again when its credential cannot be sealed after the connection was made again", async () => {
    const { client, home, ready, accounts, vault, storage, file, logged } = await readyShell()
    const sealing = storage.holdSealOf(TOKEN)
    const connecting = accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    await sealing
    const second = await connectionTo(home)
    ready(second.client)
    await second.quiet()
    const [{ accountId }] = await accountsOf(client)

    storage.seals = false
    storage.release()
    const reply = await connecting

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    await second.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(removedOn(second)).toEqual([{ accountId }])
    expect(vault.held()).toEqual([])
    expect(logged).toEqual([
      ["warn", "vault", "key not sealed", { name: sourceSecretName(accountId, "token"), error: "Error" }],
      ["warn", "sources", "credential not sealed", { accountId, error: "Error" }],
      ["info", "sources", "account without a credential removed", { accountId }]
    ])
    expect(everythingSaid(reply, logged, file)).not.toContain(TOKEN)
  })

  // The core refuses the hand-over for an account it knows no more, which tells nobody: the look after the seal finds the entry.
  it("leaves no credential behind when the account was removed while it was being sealed", async () => {
    const { client, accounts, vault, storage, logged, connection } = await readyShell()
    const sealing = storage.holdSealOf(TOKEN)
    const connecting = accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    await sealing
    const [{ accountId }] = await accountsOf(client)
    const name = sourceSecretName(accountId, "token")

    // As the command line removes an account beside the app.
    await client.call("sources.remove", { accountId })
    await connection.quiet()
    storage.release()
    await connecting
    await connection.quiet()

    expect(vault.held()).toEqual([])
    expect(await accountsOf(client)).toEqual([])
    expect(logged).toEqual([
      ["info", "sources", "account connected", { accountId, source: "fixture" }],
      ["warn", "vault", "key not handed over", { name, error: "not_found" }]
    ])
  })

  // A look that waited for anything between a listing's answer and its drop would take this entry for one whose account is gone.
  it("keeps the credential of an account that was connected while a listing asked for before it was on its way", async () => {
    const { client, home } = await emptyCore()
    const { ready, accounts, vault, logged } = shell()
    const connection = await connectionTo(home)

    ready(connection.client)
    // Nothing was awaited: the accounts are asked for, and the answer will not hold the account that is made next.
    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    await connection.quiet()
    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(connection.calls.slice(0, 3)).toEqual([SUBSCRIPTION, LISTING, ["sources.connect", { source: "fixture" }]])
    expect(vault.held()).toEqual([sourceSecretName(accountId, "token")])
    expect(await accountsOf(client)).toMatchObject([{ accountId, secrets: [{ slot: "token", held: true }] }])
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "fixture" }]])
  })

  it("seals nothing in a vault file it cannot read, and leaves that file as it was written: the account is removed again, and the window is told why", async () => {
    const { client, home } = await emptyCore()
    const other = await client.call("sources.connect", { source: "fixture" })
    const { ready, accounts, file, logged } = shell()
    // A key and the entry of an account that was never set up, both whole, beside a value of a later build's.
    const unreadable = JSON.stringify({
      "openai.apiKey": "enc:b3BlbmFp",
      [sourceSecretName(other.accountId, "token")]: "enc:b3RoZXI=",
      "later.setting": 5
    })
    fs.writeFileSync(file, unreadable)
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({
      ok: false,
      message: expect.stringMatching(/^The credential was not saved: Kuroko cannot read vault\.json .*then try again\.$/)
    })
    await connection.quiet()
    expect(fs.readFileSync(file, "utf8")).toBe(unreadable)
    expect(await accountsOf(client)).toMatchObject([{ accountId: other.accountId }])
    const [removed] = removedOn(connection)
    expect(removedOn(connection)).toHaveLength(1)
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "credential not sealed", { ...(removed as object), error: "VaultError" }],
      ["info", "sources", "account without a credential removed", removed]
    ])
    // The account whose entry the file may hold whole is still there after the next connection's look.
    const second = await connectionTo(home)
    ready(second.client)
    await second.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId: other.accountId }])
    expect(fs.readFileSync(file, "utf8")).toBe(unreadable)
    expect(everythingSaid(reply, logged, file)).not.toContain(TOKEN)
  })

  it("logs a seal that failed by the file system's code, and by the Keychain's bare label", async () => {
    const { accounts, storage, file, logged, connection } = await readyShell()

    // A folder where the vault writes beside its file, and then a Keychain that seals nothing.
    fs.mkdirSync(`${file}.tmp`)
    await accounts.connect({ source: "fixture", label: LABEL, secrets: { token: TOKEN } })
    fs.rmdirSync(`${file}.tmp`)
    storage.seals = false
    await accounts.connect({ source: "fixture", label: LABEL, secrets: { token: TOKEN } })

    await connection.quiet()
    const [first, second] = removedOn(connection) as Array<{ accountId: string }>
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "credential not sealed", { accountId: first.accountId, error: "EISDIR" }],
      ["info", "sources", "account without a credential removed", { accountId: first.accountId }],
      ["warn", "sources", "credential not sealed", { accountId: second.accountId, error: "Error" }],
      ["info", "sources", "account without a credential removed", { accountId: second.accountId }]
    ])
    const said = JSON.stringify(logged)
    expect(said).not.toContain(LABEL)
    expect(said).not.toContain(TOKEN)
  })

  it("is told in the vault's words also when the core would not remove the account again, which is logged by its code", async () => {
    const { client, home } = await emptyCore()
    const { ready, accounts, storage, file, logged } = shell()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    storage.seals = false
    core.refuse("sources.remove", new RpcError("conflict", QUOTING))

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    // The account is left to the next connection's look, which removes one that never had a credential.
    const [{ accountId }] = await accountsOf(client)
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "credential not sealed", { accountId, error: "Error" }],
      ["warn", "sources", "account without a credential not removed", { accountId, code: "conflict" }]
    ])
    const said = everythingSaid(reply, logged, file)
    expect(said).not.toContain(TOKEN)
    expect(said).not.toContain(LABEL)
  })

  // No source of this build keeps two secrets, so the vault here stands in for one that sealed a first and could not seal a second.
  it("drops what the vault holds for the account before the account is removed, when not every secret could be sealed", async () => {
    const { client, home } = await emptyCore()
    const supervisor = supervised()
    const { logged, logger } = collectingLogger()
    const did: string[] = []
    const sealed = new Set<string>()
    const vault = {
      held: (): string[] => ["openai.apiKey", ...sealed],
      remove(name: string): void {
        sealed.delete(name)
        did.push(`dropped ${name}`)
      },
      removeAccount: (): string[] => [],
      set(name: string): Promise<void> {
        sealed.add(name)
        return Promise.reject(new VaultError("made-up words of the vault"))
      }
    }
    const accounts = sourceAccounts({
      vault,
      core: supervisor.core,
      setTimer: manualTimers().setTimer,
      logger,
      fileVaultState: fileVaultOn
    })
    const real = await connectedAgain(home)
    const connection = noting({
      ...real,
      call(method, params, options) {
        if (method === "sources.remove") did.push("asked the core to remove the account")
        return real.call(method, params, options)
      }
    })
    supervisor.ready(connection.client)
    await connection.quiet()

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({ ok: false, message: "made-up words of the vault" })
    await connection.quiet()
    const [{ accountId }] = removedOn(connection) as Array<{ accountId: string }>
    // The entry first: left behind, it would keep an account whose removal the core refused, at every later look.
    expect(did).toEqual([`dropped ${sourceSecretName(accountId, "token")}`, "asked the core to remove the account"])
    expect(await accountsOf(client)).toEqual([])
    expect(logged).toEqual([
      ["warn", "sources", "credential not sealed", { accountId, error: "VaultError" }],
      ["info", "sources", "account without a credential removed", { accountId }]
    ])
  })

  // By design the vault throws nothing but its own error. What it throws all the same is no answer to a window.
  it("has a failure the vault has no words for thrown on, and leaves the account to the next connection's look", async () => {
    const { client, home } = await emptyCore()
    const supervisor = supervised()
    const { logged, logger } = collectingLogger()
    const failure = new TypeError(QUOTING)
    const vault = {
      held: (): string[] => [],
      remove: (): void => {},
      removeAccount: (): string[] => [],
      set: (): Promise<void> => Promise.reject(failure)
    }
    const accounts = sourceAccounts({
      vault,
      core: supervisor.core,
      setTimer: manualTimers().setTimer,
      logger,
      fileVaultState: fileVaultOn
    })
    const connection = await connectionTo(home)
    supervisor.ready(connection.client)
    await connection.quiet()

    await expect(accounts.connect({ source: "fixture", secrets: { token: TOKEN } })).rejects.toBe(failure)

    await connection.quiet()
    const [{ accountId }] = await accountsOf(client)
    expect(removedOn(connection)).toEqual([])
    expect(logged).toEqual([])
    // It is noted as being connected no longer, so the look that is owed to the next connection takes it.
    const second = await connectionTo(home)
    supervisor.ready(second.client)
    await second.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(logged).toEqual([["info", "sources", "account without a credential removed", { accountId }]])
  })

  // An answer of the core's is acted on before any that came after it, however close: here the two come in one breath.
  it("is kept by a look that is owed to its connection, where the answer that made it and a listing that holds it come together", async () => {
    const made = "01JABCDEFGHJKMNPQRSTVWXYZ3"
    // The accounts alone, on a connection the test answers: a hand-over would ask it for more.
    const { ready, accounts, vault, storage, timers } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    // The connection's first listing is given up, so the look in which accounts are removed stays owed.
    timers.advance(15_000)
    await turn()
    const sealing = storage.holdSealOf(TOKEN)
    const connecting = accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    // A core tells of the account it made before it answers, and the accounts are asked for at once.
    core.changed()
    const requests = ["events.subscribe", "sources.list", "sources.connect", "sources.list"]
    expect(core.asked()).toEqual(requests)

    core.answer(2, { accountId: made })
    core.answer(3, { accounts: [neverSetUp(made)] })
    await sealing
    await turn()

    // Not set up, not held and not sealed yet, and left alone.
    expect(vault.held()).toEqual([])
    expect(core.asked()).toEqual(requests)
    storage.release()
    expect(await connecting).toStrictEqual({ ok: true, accountId: made })
    // The look that was owed is made, so a later listing removes nothing either.
    expect(core.asked()).toEqual([...requests, "sources.list"])
    core.answer(4, { accounts: [neverSetUp(made)] })
    await turn()
    expect(core.asked()).toEqual([...requests, "sources.list"])
  })

  // The account stays noted as being connected until its removal was answered: a look meanwhile must not ask for a second one.
  it("is removed once when its credential cannot be sealed while a look is owed to the connection", async () => {
    const { client, home } = await emptyCore()
    const { ready, accounts, storage, logged } = shell()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    ready(connection.client)
    await connection.quiet()
    // Neither the connection's first listing nor the one the account's own event asks for is read.
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    storage.seals = false

    const reply = await accounts.connect({ source: "fixture", secrets: { token: TOKEN } })

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    const [removed] = removedOn(connection)
    // The look that the failed seal asked for read the account before its removal was answered, and asked for no second one.
    expect(connection.calls).toEqual([
      SUBSCRIPTION,
      LISTING,
      ["sources.connect", { source: "fixture" }],
      LISTING,
      LISTING,
      ["sources.remove", removed],
      LISTING
    ])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "accounts not read", { code: "internal" }],
      ["warn", "sources", "accounts not read", { code: "internal" }],
      ["warn", "sources", "credential not sealed", { ...(removed as object), error: "Error" }],
      ["info", "sources", "account without a credential removed", removed]
    ])
  })

  // What a window sends goes through the bridge's own check of it to the shell's accounts, and the window asks for the check next.
  it("is connected as a window asks it over the bridge, and the check the window asks for next passes on the credential it sent", async () => {
    const tracker = new ScriptedSource()
    // The source accepts the one credential and no other, so a check that passes found that one in the core.
    tracker.checks((secrets, passed) => (secrets.token === TOKEN ? passed : { ...passed, problem: "auth_failed", identity: null }))
    const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
    await client.subscribe(["sources.changed"])
    const { ready, accounts, vault, file, logged } = shell()
    const connection = await connectionTo(home)
    ready(connection.client)
    await connection.quiet()

    const reply = await sourceRequests(accounts).connect({ source: "fixture", label: LABEL, secrets: { token: TOKEN } })
    const [{ accountId }] = await accountsOf(client)
    // A window asks for the check once the shell has answered, and the core takes it on the connection the secret came on.
    await connection.client.call("sources.check", { accountId })
    const [account] = await listed(client, ([checked]) => !checked.checking)

    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(account).toMatchObject({
      accountId,
      label: LABEL,
      managed: true,
      configured: false,
      secrets: [{ slot: "token", held: true }],
      check: { error: null, answer: { problem: null } }
    })
    await connection.quiet()
    expect(await vault.open(sourceSecretName(accountId, "token"))).toBe(TOKEN)
    expect(everythingSaid(reply, logged, file)).not.toContain(TOKEN)
  })
})

// What Kuroko reads from Slack should stay on a disk FileVault encrypts. The shell asks macOS before it asks the core anything,
// makes the account whatever the answer, and has the window told in words when FileVault is not known to be on.
describe("an account of Slack that the shell connects", () => {
  const USER_TOKEN = "xoxp-made-up-user-token-of-a-workspace"

  /** FileVault as macOS tells it, and how often it was asked. Each answer of one `held` waits until the test lets it go. */
  function fileVault(state: FileVaultState, { held = false } = {}) {
    let asked = 0
    let letGo = (): void => {}
    const gate = held
      ? new Promise<void>((resolve) => {
          letGo = resolve
        })
      : Promise.resolve()
    return {
      fileVaultState: async (): Promise<FileVaultState> => {
        asked += 1
        await gate
        return state
      },
      asked: (): number => asked,
      answer: (): void => letGo()
    }
  }

  it("asks macOS about FileVault before it asks the core anything, and with FileVault off makes the account and says so", async () => {
    const macOS = fileVault("off", { held: true })
    const { client, accounts, vault, file, logged, connection } = await readyShell({ fileVaultState: macOS.fileVaultState })
    const before = connection.calls.length

    const connecting = accounts.connect({ source: "slack", secrets: { userToken: USER_TOKEN } })
    await turn()
    const askedFirst = asked(connection, before)
    macOS.answer()
    const reply = await connecting

    expect(askedFirst).toStrictEqual([])
    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId, notice: fileVaultNotice("off") })
    expect(asked(connection, before)).toStrictEqual([
      ["sources.connect", { source: "slack" }],
      ["sources.setSecret", { accountId, slot: "userToken", value: USER_TOKEN }]
    ])
    expect(macOS.asked()).toBe(1)
    await connection.quiet()
    expect(await vault.open(sourceSecretName(accountId, "userToken"))).toBe(USER_TOKEN)
    expect(logged).toEqual([
      ["info", "sources", "account connected", { accountId, source: "slack" }],
      ["warn", "sources", "file vault not on", { source: "slack", state: "off" }]
    ])
    expect(everythingSaid(reply, logged, file)).not.toContain(USER_TOKEN)
  })

  it("makes the account where macOS could not say whether FileVault is on, and says that in words of its own", async () => {
    const macOS = fileVault("unknown")
    const { client, accounts, logged } = await readyShell({ fileVaultState: macOS.fileVaultState })

    const reply = await accounts.connect({ source: "slack", secrets: { userToken: USER_TOKEN } })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId, notice: fileVaultNotice("unknown") })
    expect(fileVaultNotice("unknown")).not.toBe(fileVaultNotice("off"))
    expect(logged).toEqual([
      ["info", "sources", "account connected", { accountId, source: "slack" }],
      ["warn", "sources", "file vault not on", { source: "slack", state: "unknown" }]
    ])
  })

  it("makes the account as it makes any other while FileVault is on, with no words beside it", async () => {
    const macOS = fileVault("on")
    const { client, accounts, logged } = await readyShell({ fileVaultState: macOS.fileVaultState })

    const reply = await accounts.connect({ source: "slack", secrets: { userToken: USER_TOKEN } })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(macOS.asked()).toBe(1)
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "slack" }]])
  })

  it("has no words of FileVault in an answer that made no account: the core refused it, or its credential was not sealed", async () => {
    const { client, home } = await emptyCore()
    const macOS = fileVault("off")
    const { ready, accounts, storage, logged } = shell({ fileVaultState: macOS.fileVaultState })
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    core.refuse("sources.connect", new RpcError("unavailable", QUOTING))

    const refused = await accounts.connect({ source: "slack", secrets: { userToken: USER_TOKEN } })
    storage.seals = false
    const notSealed = await accounts.connect({ source: "slack", secrets: { userToken: USER_TOKEN } })

    expect(refused).toStrictEqual({ ok: false, error: { code: "unavailable" } })
    expect(notSealed).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    expect(macOS.asked()).toBe(2)
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    expect(logged.filter(([, , line]) => line === "file vault not on")).toEqual([])
  })

  // Only a source whose content should stay on a disk FileVault encrypts has macOS asked about it.
  it("leaves FileVault unasked for Linear, which connects with no words beside it while FileVault is off", async () => {
    const macOS = fileVault("off")
    const { client, accounts, logged } = await readyShell({ fileVaultState: macOS.fileVaultState })

    const reply = await accounts.connect({ source: "linear", secrets: { apiKey: TOKEN } })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(macOS.asked()).toBe(0)
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "linear" }]])
  })
})

// What Kuroko reads from Google's calendar should stay on a disk FileVault encrypts, as Slack's messages should. A Google
// credential is a grant only a sign-in makes, so no window hands the shell one in place of an account's own.
describe("an account of Google that the shell connects", () => {
  const GOOGLE_SECRETS = {
    clientId: "made-up-client-id.apps.googleusercontent.com",
    clientSecret: "made-up-client-secret-of-a-desktop-client",
    refreshToken: "made-up-refresh-token-of-a-google-grant"
  }
  const OTHER_GOOGLE_SECRETS = {
    clientId: "made-up-client-id-of-another-project.apps.googleusercontent.com",
    clientSecret: "made-up-client-secret-of-another-desktop-client",
    refreshToken: "made-up-refresh-token-of-another-google-grant"
  }
  /** The account a connection that the test answers lists. */
  const NAMED_ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ7"

  /** FileVault as macOS tells it, and how often it was asked. */
  function fileVaultSaying(state: FileVaultState) {
    let asked = 0
    const fileVaultState = async (): Promise<FileVaultState> => {
      asked += 1
      return state
    }
    return { fileVaultState, asked: (): number => asked }
  }

  /** Holds an answer of the shell's, the lines it logged and the vault's file to holding none of the secrets of these tests. */
  function holdsNoSecret(reply: unknown, logged: unknown[][], file: string): void {
    const said = everythingSaid(reply, logged, file)
    for (const secret of [...Object.values(GOOGLE_SECRETS), ...Object.values(OTHER_GOOGLE_SECRETS)]) expect(said).not.toContain(secret)
  }

  it.each(["off", "unknown"] as const)("is made with FileVault %s, and comes with the words the shell has for that", async (state) => {
    const macOS = fileVaultSaying(state)
    const { client, accounts, vault, file, logged, connection } = await readyShell({ fileVaultState: macOS.fileVaultState })
    const before = connection.calls.length

    const reply = await accounts.connect({ source: "google", secrets: GOOGLE_SECRETS })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId, notice: fileVaultNotice(state) })
    expect(macOS.asked()).toBe(1)
    expect(asked(connection, before)).toStrictEqual([
      ["sources.connect", { source: "google" }],
      ...SOURCE_SECRET_SLOTS.google.map((slot) => ["sources.setSecret", { accountId, slot, value: GOOGLE_SECRETS[slot] }])
    ])
    await connection.quiet()
    for (const slot of SOURCE_SECRET_SLOTS.google) expect(await vault.open(sourceSecretName(accountId, slot))).toBe(GOOGLE_SECRETS[slot])
    expect(logged).toEqual([
      ["info", "sources", "account connected", { accountId, source: "google" }],
      ["warn", "sources", "file vault not on", { source: "google", state }]
    ])
    holdsNoSecret(reply, logged, file)
  })

  it("is made as any other while FileVault is on, with no words beside it", async () => {
    const macOS = fileVaultSaying("on")
    const { client, accounts, logged } = await readyShell({ fileVaultState: macOS.fileVaultState })

    const reply = await accounts.connect({ source: "google", secrets: GOOGLE_SECRETS })

    const [{ accountId }] = await accountsOf(client)
    expect(reply).toStrictEqual({ ok: true, accountId })
    expect(macOS.asked()).toBe(1)
    expect(logged).toEqual([["info", "sources", "account connected", { accountId, source: "google" }]])
  })

  // While no check has named who the account acts as, the shell would hand a credential over with sources.setSecret, which the
  // core takes from any source: the shell refuses it first, as it does whoever is named.
  it("takes no credential in place of its own: conflict, with the core asked for the listing alone and nothing sealed", async () => {
    const { client, accounts, vault, file, logged, connection } = await readyShell()
    await accounts.connect({ source: "google", secrets: GOOGLE_SECRETS })
    const [{ accountId, identity }] = await accountsOf(client)
    expect(identity).toBeNull()
    await connection.quiet()
    logged.length = 0
    const before = connection.calls.length

    const reply = await accounts.replaceCredential({ accountId, secrets: OTHER_GOOGLE_SECRETS })

    expect(reply).toStrictEqual({ ok: false, error: { code: "conflict" } })
    await connection.quiet()
    expect(connection.calls.slice(before)).toEqual([LISTING])
    for (const slot of SOURCE_SECRET_SLOTS.google) expect(await vault.open(sourceSecretName(accountId, slot))).toBe(GOOGLE_SECRETS[slot])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: null }])
    expect(logged).toEqual([])
    holdsNoSecret(reply, logged, file)

    // An account a check has named, on a connection the test answers: the listing is all the core is asked for here too.
    const alone = shell({ handOver: false })
    const core = scriptedConnection()
    alone.ready(core.client)
    core.listNone(1)
    await turn()
    const named: Account = {
      ...neverSetUp(NAMED_ACCOUNT),
      source: "google",
      label: "google",
      identity: { ref: "google:made-up-person", name: "Made-up Person" },
      secrets: SOURCE_SECRET_SLOTS.google.map((slot) => ({ slot, held: true }))
    }
    const replacing = alone.accounts.replaceCredential({ accountId: NAMED_ACCOUNT, secrets: OTHER_GOOGLE_SECRETS })
    core.answer(2, { accounts: [named] })
    await turn()
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list"])
    expect(await replacing).toStrictEqual({ ok: false, error: { code: "conflict" } })
    expect(alone.logged).toEqual([])
  })
})

// The core has a credential before the vault does. The source of these tests takes every credential for the account's own
// person but two: one acts as somebody else, and one is refused.
describe("a credential that replaces an account's own", () => {
  const NEW_TOKEN = "made-up-token-of-the-same-person"
  const STRANGERS_TOKEN = "made-up-token-of-somebody-else"
  const REFUSED_TOKEN = "made-up-token-the-source-refuses"
  const TAKEN = { ok: true, saved: true, inUse: true }
  const UNAVAILABLE = { ok: false, error: { code: "unavailable" } }
  const NOT_FOUND = { ok: false, error: { code: "not_found" } }
  const INVALID = { ok: false, error: { code: "invalid_params" } }
  const CONFLICT = { ok: false, error: { code: "conflict" } }
  /** The account a connection that the test answers lists, the name its secret is sealed under, and the ids of two offers. */
  const SCRIPTED_ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ4"
  const SCRIPTED = sourceSecretName(SCRIPTED_ACCOUNT, "token")
  const OFFER = "01JABCDEFGHJKMNPQRSTVWXYZ5"
  const ANOTHER_OFFER = "01JABCDEFGHJKMNPQRSTVWXYZ6"
  /** The call that offers the core a credential for an account, and the one that hands it over as the vault has sealed it. */
  const offered = (accountId: string, token: string): unknown => ["sources.replaceCredential", { accountId, secrets: { token } }]
  const handedOver = (accountId: string, token: string): unknown => ["sources.setSecret", { accountId, slot: "token", value: token }]

  /** Holds an answer of the shell's, the lines it logged and the vault's file to holding none of the credentials of these tests. */
  function holdsNoCredential(reply: unknown, logged: unknown[][], file: string): void {
    const said = everythingSaid(reply, logged, file)
    for (const credential of [TOKEN, NEW_TOKEN, STRANGERS_TOKEN, REFUSED_TOKEN]) expect(said).not.toContain(credential)
  }

  /**
   * A core with one account that the shell connected, and that no check has named anybody for yet: the vault holds its
   * credential, and the core uses it. `shown` holds each credential the source is asked about.
   */
  async function connectedAccount() {
    const tracker = new ScriptedSource()
    const shown: string[] = []
    tracker.checks((secrets, passed) => {
      shown.push(secrets.token)
      if (secrets.token === REFUSED_TOKEN) return { ...passed, problem: "auth_failed", identity: null }
      return secrets.token === STRANGERS_TOKEN ? { ...passed, identity: { ref: "scripted:user:else", name: "Somebody Else" } } : passed
    })
    const temp = ownTempHome()
    const options = { devMethods: true, connectors: tracker.registry }
    const first = await ownTestCore(options, temp)
    const { client, home } = first
    await client.subscribe(["sources.changed"])
    const made = shell()
    const connection = await connectionTo(home)
    made.ready(connection.client)
    await connection.quiet()
    await made.accounts.connect({ source: "fixture", secrets: { token: TOKEN } })
    const [{ accountId }] = await accountsOf(client)
    await connection.quiet()
    // What connecting the account logged is none of what a test here looks at.
    made.logged.length = 0
    // As the supervisor does with a process that went: that core is stopped, and another started on its folder.
    const startedAgain = async () => {
      client.close()
      await first.core.stop()
      const second = await ownTestCore(options, temp)
      await second.client.subscribe(["sources.changed"])
      return second
    }
    const name = sourceSecretName(accountId, "token")
    return { ...made, client, home, clock: first.platform.clock, tracker, shown, connection, accountId, name, startedAgain }
  }

  /** That account once a check has named who it acts as: `shown` holds each credential the source is asked about from here on. */
  async function checkedAccount() {
    const made = await connectedAccount()
    const { client, shown, connection, accountId } = made
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking && account.identity !== null)
    await connection.quiet()
    shown.length = 0
    return made
  }

  /** An account as a core lists one that a check has named, with the credential that was last offered in its place, if one was. */
  function namedAccount(candidate: Account["candidate"] = null): Account {
    return {
      ...neverSetUp(SCRIPTED_ACCOUNT),
      identity: { ref: "scripted:user:scripted", name: "Scripted Person" },
      check: { at: "2025-01-01T00:00:00.000Z", error: null, answer: { problem: null, missing: [], containers: [], expiresAt: null } },
      secrets: [{ slot: "token", held: true }],
      candidate
    }
  }

  /**
   * The accounts alone, on a connection the test answers as a core would: a hand-over would ask it for more. The vault holds
   * the credential of the one account that is listed, and a request to replace it has had its offer answered under `OFFER`.
   */
  async function offeredOverScripted() {
    const made = shell({ handOver: false })
    const core = scriptedConnection()
    made.ready(core.client)
    core.answer(1, { accounts: [namedAccount()] })
    await turn()
    await made.vault.set(SCRIPTED, TOKEN)
    const replacing = made.accounts.replaceCredential({ accountId: SCRIPTED_ACCOUNT, secrets: { token: NEW_TOKEN } })
    core.answer(2, { accounts: [namedAccount()] })
    await turn()
    core.answer(3, { offerId: OFFER })
    await turn()
    // The listing the shell asks for next, the request made as the fourth, is the test's to answer.
    return { ...made, core, replacing }
  }

  it("of the same person is taken by the core, and sealed only then", async () => {
    const { client, clock, tracker, shown, accounts, vault, file, logged, connection, accountId, name } = await checkedAccount()
    tracker.checking({ pauseMs: 1_000 })
    const before = connection.calls.length
    let reply: unknown
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } }).then((answered) => (reply = answered))
    await listed(client, ([account]) => account.candidate?.state === "checking")
    // By this answer the core's check of the offer has reached its wait.
    await client.call("health", {})

    clock.advance(999)
    await connection.quiet()
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "checking" } }])
    expect(reply).toBeUndefined()
    expect(await vault.open(name)).toBe(TOKEN)

    clock.advance(1)
    await replacing
    expect(reply).toStrictEqual(TAKEN)
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    expect(vault.held()).toEqual([name])
    await connection.quiet()
    // Offered once, and handed over once more as the vault sealed it, which changes nothing in a core that uses it already.
    expect(asked(connection, before)).toStrictEqual([offered(accountId, NEW_TOKEN), handedOver(accountId, NEW_TOKEN)])
    expect(await accountsOf(client)).toMatchObject([
      { accountId, candidate: { state: "accepted", problem: null }, secrets: [{ slot: "token", held: true }] }
    ])
    expect(shown).toEqual([NEW_TOKEN])
    expect(logged).toEqual([["info", "sources", "credential replaced", { accountId }]])
    holdsNoCredential(reply, logged, file)
  })

  it("of another person is refused as other_identity, and the vault keeps the old one", async () => {
    const { client, shown, accounts, vault, file, logged, connection, accountId, name } = await checkedAccount()
    const before = connection.calls.length

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: STRANGERS_TOKEN } })

    expect(reply).toStrictEqual({ ok: false, refused: "other_identity" })
    await connection.quiet()
    expect(shown).toEqual([STRANGERS_TOKEN])
    expect(vault.held()).toEqual([name])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection, before)).toStrictEqual([offered(accountId, STRANGERS_TOKEN)])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "refused", problem: "other_identity" } }])
    expect(logged).toEqual([])
    holdsNoCredential(reply, logged, file)
  })

  it("that the source refuses is answered with the check's own code", async () => {
    const { client, shown, accounts, vault, file, logged, connection, accountId, name } = await checkedAccount()
    const before = connection.calls.length

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: REFUSED_TOKEN } })

    expect(reply).toStrictEqual({ ok: false, refused: "auth_failed" })
    await connection.quiet()
    expect(shown).toEqual([REFUSED_TOKEN])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection, before)).toStrictEqual([offered(accountId, REFUSED_TOKEN)])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "refused", problem: "auth_failed" } }])
    expect(logged).toEqual([])
    holdsNoCredential(reply, logged, file)
  })

  // The protocol lets a core refuse an offer and name no code: the answer then says that much.
  it("that the core refuses with no code is answered as refused", async () => {
    const { core, replacing, vault, logged } = await offeredOverScripted()

    core.answer(4, { accounts: [namedAccount({ offerId: OFFER, state: "refused", problem: null })] })

    expect(await replacing).toStrictEqual({ ok: false, refused: "refused" })
    expect(await vault.open(SCRIPTED)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  it("is in use and not saved when the core took it and the Keychain cannot seal it", async () => {
    const { client, accounts, vault, storage, file, logged, connection, accountId, name } = await checkedAccount()
    storage.seals = false

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })

    expect(reply).toStrictEqual({ ok: true, saved: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    expect(await vault.open(name)).toBe(TOKEN)
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "accepted", problem: null } }])
    expect(logged).toEqual([
      ["warn", "vault", "key not sealed", { name, error: "Error" }],
      ["warn", "sources", "credential in use and not sealed", { accountId, error: "Error" }]
    ])
    holdsNoCredential(reply, logged, file)
  })

  it("is in use and not saved when the vault's file cannot be read, and that file is left as it was written", async () => {
    const { client, accounts, file, logged, connection, accountId } = await checkedAccount()
    // The account's entry as the vault wrote it, beside a value of a later build's.
    const unreadable = JSON.stringify({ ...(JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>), "later.setting": 5 })
    fs.writeFileSync(file, unreadable)

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })

    expect(reply).toStrictEqual({
      ok: true,
      saved: false,
      message: expect.stringMatching(/^The credential was not saved: Kuroko cannot read vault\.json .*then try again\.$/)
    })
    await connection.quiet()
    expect(fs.readFileSync(file, "utf8")).toBe(unreadable)
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "accepted", problem: null } }])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([
      ["warn", "sources", "credential in use and not sealed", { accountId, error: "VaultError" }]
    ])
    holdsNoCredential(reply, logged, file)
  })

  it("is refused as not_found for an account the core does not run, and for an id no account has", async () => {
    const { client, accounts, vault, logged, connection, accountId, name } = await checkedAccount()
    const before = connection.calls.length

    expect(await accounts.replaceCredential({ accountId: GONE_ACCOUNT, secrets: { token: NEW_TOKEN } })).toStrictEqual(NOT_FOUND)

    // The shell's own reading of the core's accounts answered: the core was offered nothing.
    await connection.quiet()
    expect(connection.calls.slice(before)).toEqual([LISTING])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: null }])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])

    // An account the core does not run is listed with no secret to hold: on a connection the test answers.
    const alone = shell({ handOver: false })
    const core = scriptedConnection()
    alone.ready(core.client)
    core.listNone(1)
    await turn()
    const replacing = alone.accounts.replaceCredential({ accountId: SCRIPTED_ACCOUNT, secrets: { token: NEW_TOKEN } })
    core.answer(2, { accounts: [{ ...namedAccount(), managed: false, secrets: [] }] })
    expect(await replacing).toStrictEqual(NOT_FOUND)
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list"])
    expect(alone.logged).toEqual([])
  })

  it("is refused as invalid_params when the secrets are not one for each slot the listing names", async () => {
    const { client, accounts, vault, logged, connection, accountId, name } = await checkedAccount()
    const before = connection.calls.length

    expect(await accounts.replaceCredential({ accountId, secrets: {} })).toStrictEqual(INVALID)
    // Past the compiler, as whatever a window sends is: a slot the source lacks, alone and beside its own.
    expect(await accounts.replaceCredential({ accountId, secrets: { newSlot: NEW_TOKEN } as never })).toStrictEqual(INVALID)
    expect(await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN, newSlot: OTHER_TOKEN } as never })).toStrictEqual(
      INVALID
    )
    // A slot that is named with nothing in it holds no secret.
    expect(await accounts.replaceCredential({ accountId, secrets: { token: undefined } })).toStrictEqual(INVALID)

    // Each was held against the slots the core lists for the account, and the core was offered nothing.
    await connection.quiet()
    expect(connection.calls.slice(before)).toEqual([LISTING, LISTING, LISTING, LISTING])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: null }])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  // A credential for one slot fewer than the account keeps would pass for a whole one.
  it("is refused as invalid_params when the listing names a slot this build keeps no secret under", async () => {
    const { ready, accounts, logged } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    core.listNone(1)
    await turn()
    const laterSlots = [
      { slot: "token", held: true },
      { slot: "laterSlot", held: true }
    ]

    const replacing = accounts.replaceCredential({ accountId: SCRIPTED_ACCOUNT, secrets: { token: NEW_TOKEN } })
    core.answer(2, { accounts: [{ ...namedAccount(), secrets: laterSlots }] })

    expect(await replacing).toStrictEqual(INVALID)
    expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list"])
    expect(logged).toEqual([])
  })

  it("is not asked for while no core is ready", async () => {
    const { client, stopped, accounts, vault, logged, connection, accountId, name } = await checkedAccount()
    const before = connection.calls.length

    expect(await shell().accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })).toStrictEqual(UNAVAILABLE)

    // Nor on a connection the supervisor has let go of, on which the core still answers.
    stopped()
    expect(await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })).toStrictEqual(UNAVAILABLE)
    await connection.quiet()
    expect(connection.calls.slice(before)).toEqual([])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: null }])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  // On another folder the vault's entry would go as one whose account is gone, and the test would pass for that.
  it("is lost with a core that is started again on the same folder: unavailable, nothing sealed, and the old credential still opens", async () => {
    const made = await checkedAccount()
    const { client, tracker, ready, restarting, accounts, vault, file, logged, connection, accountId, name, startedAgain } = made
    tracker.checking({ pauseMs: 1_000 })
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await listed(client, ([account]) => account.candidate?.state === "checking")
    await connection.quiet()

    // The core's process goes while the source is being asked about the offer.
    restarting()
    const second = await startedAgain()
    const again = await connectionTo(second.home)
    ready(again.client)
    const reply = await replacing

    expect(reply).toStrictEqual(UNAVAILABLE)
    await again.quiet()
    expect(vault.held()).toEqual([name])
    expect(await vault.open(name)).toBe(TOKEN)
    // The core that started knows of no offer, and was handed the credential the vault holds.
    expect(await accountsOf(second.client)).toMatchObject([{ accountId, candidate: null, secrets: [{ slot: "token", held: true }] }])
    expect(asked(again)).toStrictEqual([SUBSCRIPTION, handedOver(accountId, TOKEN)])
    expect(logged).toEqual([])
    holdsNoCredential(reply, logged, file)
  })

  it.each(["failed", "stopped"] as const)("is lost when the supervisor gives the core up: %s", async (givenUp) => {
    const made = await checkedAccount()
    const { client, clock, tracker, accounts, vault, logged, connection, accountId, name } = made
    tracker.checking({ pauseMs: 1_000 })
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await listed(client, ([account]) => account.candidate?.state === "checking")
    await connection.quiet()

    made[givenUp]()

    expect(await replacing).toStrictEqual(UNAVAILABLE)
    // A core that still answers takes the credential after all, and nothing follows it here.
    await client.call("health", {})
    clock.advance(1_000)
    await listed(client, ([account]) => account.candidate?.state === "accepted")
    await connection.quiet()
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  // A supervisor that was asked to stop has let go of a connection on which the core still answers: no look would end the wait.
  it("is lost when its offer is answered only once the supervisor has given the core up", async () => {
    const { client, home, ready, stopped, accounts, vault, logged, accountId, name } = await checkedAccount()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.replaceCredential")
    ready(slow.client)
    await connection.quiet()
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await listed(client, ([account]) => account.candidate?.state === "accepted")
    await connection.quiet()

    stopped()
    slow.release()

    expect(await replacing).toStrictEqual(UNAVAILABLE)
    await connection.quiet()
    expect(await vault.open(name)).toBe(TOKEN)
    expect(logged).toEqual([])
  })

  // The core keeps an offer's standing whichever connection asks: the listing of the next one still holds it.
  it("is followed over a connection that is made again to the same core, and is in use on that one", async () => {
    const { client, clock, home, tracker, ready, accounts, vault, logged, connection, accountId, name } = await checkedAccount()
    tracker.checking({ pauseMs: 1_000 })
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await listed(client, ([account]) => account.candidate?.state === "checking")
    // The offer's id was heard on the first connection, which is closed as the second becomes ready.
    await connection.quiet()
    const second = await connectionTo(home)

    ready(second.client)
    await second.quiet()
    await client.call("health", {})
    clock.advance(1_000)

    expect(await replacing).toStrictEqual(TAKEN)
    await second.quiet()
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    // Handed what the vault held as the connection was made, and the new one as the vault sealed it.
    expect(asked(second)).toStrictEqual([SUBSCRIPTION, handedOver(accountId, TOKEN), handedOver(accountId, NEW_TOKEN)])
    expect(logged).toEqual([["info", "sources", "credential replaced", { accountId }]])
  })

  it.each(["accepted", "refused", "checking"] as const)(
    "is lost, and seals nothing, when the listing holds another offer's candidate in its place: one that is %s",
    async (state) => {
      const { core, replacing, vault, logged } = await offeredOverScripted()
      // Asked for as the wait began: no event of the core's says that an offer was taken.
      expect(core.asked()).toEqual(["events.subscribe", "sources.list", "sources.list", "sources.replaceCredential", "sources.list"])

      const problem = state === "refused" ? "other_identity" : null
      core.answer(4, { accounts: [namedAccount({ offerId: ANOTHER_OFFER, state, problem })] })

      expect(await replacing).toStrictEqual(UNAVAILABLE)
      expect(await vault.open(SCRIPTED)).toBe(TOKEN)
      expect(core.asked()).toHaveLength(5)
      expect(logged).toEqual([])
    }
  )

  // An answer of the core's is acted on before any that came after it: a listing from before the offer says nothing of it.
  it("is not lost by a listing the core answered before its offer, where the two answers come together", async () => {
    const { ready, accounts, vault } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    core.answer(1, { accounts: [namedAccount()] })
    await turn()
    await vault.set(SCRIPTED, TOKEN)
    const replacing = accounts.replaceCredential({ accountId: SCRIPTED_ACCOUNT, secrets: { token: NEW_TOKEN } })
    // The core tells of a change, so its accounts are asked for before the request's own listing is answered.
    core.changed()
    core.answer(2, { accounts: [namedAccount()] })
    await turn()
    const requests = ["events.subscribe", "sources.list", "sources.list", "sources.list", "sources.replaceCredential"]
    expect(core.asked()).toEqual(requests)

    core.answer(3, { accounts: [namedAccount()] })
    core.answer(4, { offerId: OFFER })
    await turn()

    // The listing that holds no offer ended no wait: the accounts are asked for again, and the offer is read from that answer.
    expect(core.asked()).toEqual([...requests, "sources.list"])
    core.answer(5, { accounts: [namedAccount({ offerId: OFFER, state: "accepted", problem: null })] })
    expect(await replacing).toStrictEqual(TAKEN)
    expect(await vault.open(SCRIPTED)).toBe(NEW_TOKEN)
  })

  it("is lost when the account is removed while its offer is checked", async () => {
    const { client, tracker, accounts, vault, file, logged, connection, accountId } = await checkedAccount()
    tracker.checking({ pauseMs: 1_000 })
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await listed(client, ([account]) => account.candidate?.state === "checking")

    // As the command line removes an account beside the app.
    await client.call("sources.remove", { accountId })
    const reply = await replacing

    expect(reply).toStrictEqual(UNAVAILABLE)
    await connection.quiet()
    expect(await accountsOf(client)).toEqual([])
    // Nothing was sealed, and what the vault held for the account went with it.
    expect(vault.held()).toEqual([])
    expect(logged).toEqual([])
    holdsNoCredential(reply, logged, file)
  })

  it("is asked about again 5,000 ms after the listing could not be read: not at 4,999", async () => {
    const { client, clock, home, tracker, ready, accounts, vault, timers, logged, accountId, name } = await checkedAccount()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    tracker.checking({ pauseMs: 1_000 })
    let reply: unknown
    void accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } }).then((answered) => (reply = answered))
    await listed(client, ([account]) => account.candidate?.state === "checking")
    await connection.quiet()
    // The listing that the end of the core's check has the shell ask for is not read.
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    await client.call("health", {})
    clock.advance(1_000)
    await listed(client, ([account]) => account.candidate?.state === "accepted")
    await connection.quiet()
    const notRead = ["warn", "sources", "accounts not read", { code: "internal" }]
    expect(logged).toEqual([notRead])
    expect(timers.pending()).toBe(1)

    timers.advance(4_999)
    await connection.quiet()
    expect(reply).toBeUndefined()
    expect(await vault.open(name)).toBe(TOKEN)

    timers.advance(1)
    await connection.quiet()
    expect(reply).toStrictEqual(TAKEN)
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    expect(timers.pending()).toBe(0)
    // The wait is over: a listing that is not read from here on is left to the next change the core tells of.
    core.refuse("sources.list", new RpcError("internal", QUOTING))
    await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()
    expect(logged).toEqual([notRead, ["info", "sources", "credential replaced", { accountId }], notRead])
    expect(timers.pending()).toBe(0)
  })

  it("is answered conflict while the shell is replacing that account's credential, with the core asked nothing, and the first request is answered", async () => {
    const { client, clock, tracker, accounts, vault, storage, connection, accountId, name } = await checkedAccount()
    tracker.checking({ pauseMs: 1_000 })
    const sealing = storage.holdSealOf(NEW_TOKEN)
    const before = connection.calls.length
    const again = (): Promise<unknown> => accounts.replaceCredential({ accountId, secrets: { token: STRANGERS_TOKEN } })

    const first = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    // From the first request's start: nothing was awaited, and it has not read the core's accounts yet.
    expect(await again()).toStrictEqual(CONFLICT)
    // While the core checks its offer, during which another account's credential is the shell's to ask about.
    await listed(client, ([account]) => account.candidate?.state === "checking")
    expect(await again()).toStrictEqual(CONFLICT)
    expect(await accounts.replaceCredential({ accountId: GONE_ACCOUNT, secrets: { token: NEW_TOKEN } })).toStrictEqual(NOT_FOUND)
    // And until its seal has ended: the core has taken the credential, and the Keychain holds the seal.
    await client.call("health", {})
    clock.advance(1_000)
    await sealing
    expect(await again()).toStrictEqual(CONFLICT)
    await connection.quiet()
    expect(asked(connection, before)).toStrictEqual([offered(accountId, NEW_TOKEN)])

    storage.release()
    expect(await first).toStrictEqual(TAKEN)
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    // The next request is taken: the core is offered its credential, and refuses that one.
    tracker.checking()
    expect(await again()).toStrictEqual({ ok: false, refused: "other_identity" })
  })

  it("is given up as unavailable when the core has not answered the offer within 15,000 ms: not at 14,999, and an offer the core takes after all is followed by no seal", async () => {
    const { client, home, ready, accounts, vault, timers, logged, accountId, name } = await checkedAccount()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.replaceCredential")
    ready(slow.client)
    await connection.quiet()
    const before = connection.calls.length
    let reply: unknown
    void accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } }).then((answered) => (reply = answered))
    // The core took the offer at once, and its check has passed. Only its answer is on its way for longer than the shell waits.
    await listed(client, ([account]) => account.candidate?.state === "accepted")
    await connection.quiet()

    timers.advance(14_999)
    await connection.quiet()
    expect(reply).toBeUndefined()

    timers.advance(1)
    await connection.quiet()
    expect(reply).toStrictEqual(UNAVAILABLE)
    expect(logged).toEqual([["warn", "sources", "call not answered", { method: "sources.replaceCredential", waitedMs: 15_000 }]])

    slow.release()
    await connection.quiet()
    // The window was told that nothing came of it, so the answer that names the offer is followed by nothing.
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection, before)).toStrictEqual([offered(accountId, NEW_TOKEN)])
    expect(logged).toHaveLength(1)
    expect(timers.pending()).toBe(0)
  })

  // The core that took the credential is gone, and the one in its place was handed what the vault held then.
  it("is saved and not said to be in use when a core that started while it was being sealed was handed the old one", async () => {
    const { client, shown, ready, restarting, accounts, vault, storage, file, logged, accountId, name, startedAgain } =
      await checkedAccount()
    const sealing = storage.holdSealOf(NEW_TOKEN)
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await sealing
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "accepted" } }])
    restarting()
    const second = await startedAgain()
    const connection = await connectionTo(second.home)
    ready(connection.client)
    await connection.quiet()

    storage.release()
    const reply = await replacing

    expect(reply).toStrictEqual({ ok: true, saved: true, inUse: false })
    await connection.quiet()
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    expect(asked(connection)).toStrictEqual([SUBSCRIPTION, handedOver(accountId, TOKEN), handedOver(accountId, NEW_TOKEN)])
    expect(logged).toEqual([
      ["info", "sources", "credential replaced", { accountId }],
      ["warn", "vault", "key not handed over", { name, error: "conflict" }]
    ])
    // Checked on the core that started, the account shows its source the old credential.
    await second.client.call("sources.check", { accountId })
    await listed(second.client, ([account]) => !account.checking)
    expect(shown).toEqual([NEW_TOKEN, TOKEN])
    holdsNoCredential(reply, logged, file)
  })

  it("is said only to be not saved when its seal failed and a core started meanwhile", async () => {
    const { ready, restarting, accounts, vault, storage, file, logged, accountId, name, startedAgain } = await checkedAccount()
    const sealing = storage.holdSealOf(NEW_TOKEN)
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await sealing
    restarting()
    const second = await startedAgain()
    const connection = await connectionTo(second.home)
    ready(connection.client)
    await connection.quiet()

    storage.seals = false
    storage.release()
    const reply = await replacing

    expect(reply).toStrictEqual({ ok: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection)).toStrictEqual([SUBSCRIPTION, handedOver(accountId, TOKEN)])
    expect(logged).toEqual([
      ["warn", "vault", "key not sealed", { name, error: "Error" }],
      ["warn", "sources", "credential in use and not sealed", { accountId, error: "Error" }]
    ])
    holdsNoCredential(reply, logged, file)
  })

  // By design the vault throws nothing but its own error. What it throws all the same is no answer to a window.
  it("has a failure the vault has no words for thrown on, and takes the next request for the account", async () => {
    const { home, accountId, name } = await checkedAccount()
    const supervisor = supervised()
    const { logged, logger } = collectingLogger()
    const failure = new TypeError(QUOTING)
    const vault = {
      held: (): string[] => [name],
      remove: (): void => {},
      removeAccount: (): string[] => [],
      set: (): Promise<void> => Promise.reject(failure)
    }
    const accounts = sourceAccounts({
      vault,
      core: supervisor.core,
      setTimer: manualTimers().setTimer,
      logger,
      fileVaultState: fileVaultOn
    })
    const connection = await connectionTo(home)
    supervisor.ready(connection.client)
    await connection.quiet()

    await expect(accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })).rejects.toBe(failure)

    // Not refused as one that is still being replaced: the core is offered the next one too.
    await expect(accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })).rejects.toBe(failure)
    await connection.quiet()
    expect(asked(connection)).toStrictEqual([SUBSCRIPTION, offered(accountId, NEW_TOKEN), offered(accountId, NEW_TOKEN)])
    expect(logged).toEqual([])
  })

  // The core has it first here too: its answer is held back, and until the shell hears it the vault keeps the old one.
  it("is set again without an offer while no check has named who the account acts as", async () => {
    const { client, home, shown, ready, accounts, vault, file, logged, accountId, name } = await connectedAccount()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.setSecret")
    ready(slow.client)
    await connection.quiet()
    const before = connection.calls.length
    let reply: unknown
    void accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } }).then((answered) => (reply = answered))
    await connection.quiet()
    expect(asked(connection, before)).toStrictEqual([handedOver(accountId, NEW_TOKEN)])
    expect(reply).toBeUndefined()
    expect(await vault.open(name)).toBe(TOKEN)

    slow.release()
    await connection.quiet()
    expect(reply).toStrictEqual(TAKEN)
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    // Handed over once more as the vault sealed it, and offered at no time.
    expect(asked(connection, before)).toStrictEqual([handedOver(accountId, NEW_TOKEN), handedOver(accountId, NEW_TOKEN)])
    // The check a window asks for next shows the source the new one.
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking)
    expect(shown).toEqual([NEW_TOKEN])
    expect(logged).toEqual([["info", "sources", "credential replaced", { accountId }]])
    holdsNoCredential(reply, logged, file)
  })

  // An account that is simply gone does not come this far: the shell's own reading of the core's accounts answers first.
  it("is not sealed when the core refuses to have it set again", async () => {
    const { client, home, ready, accounts, vault, file, logged, accountId, name } = await connectedAccount()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    await connection.quiet()
    const before = connection.calls.length
    core.refuse("sources.setSecret", new RpcError("not_found", QUOTING))

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })

    expect(reply).toStrictEqual(NOT_FOUND)
    await connection.quiet()
    // Asked once to set it again, and offered nothing after that refusal.
    expect(connection.calls.slice(before)).toEqual([LISTING, handedOver(accountId, NEW_TOKEN)])
    expect(await vault.open(name)).toBe(TOKEN)
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: null }])
    expect(logged).toEqual([])
    holdsNoCredential(reply, logged, file)
  })

  // The listing a request reads can be older than a check's end: the core then holds the credential against the person named.
  it("turns to an offer when a check has named somebody since the listing was read", async () => {
    const { client, home, shown, ready, accounts, vault, file, logged, accountId, name } = await connectedAccount()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.list")
    ready(slow.client)
    await connection.quiet()
    const before = connection.calls.length
    const replacing = accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })
    await connection.quiet()
    // The core has answered that nobody is named, and that answer is still on its way when a check names somebody.
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking && account.identity !== null)

    slow.release()
    const reply = await replacing

    expect(reply).toStrictEqual(TAKEN)
    await connection.quiet()
    expect(await vault.open(name)).toBe(NEW_TOKEN)
    // Set again first, which the core refused, then offered, and handed over as the vault sealed it.
    expect(asked(connection, before)).toStrictEqual([
      handedOver(accountId, NEW_TOKEN),
      offered(accountId, NEW_TOKEN),
      handedOver(accountId, NEW_TOKEN)
    ])
    expect(await accountsOf(client)).toMatchObject([{ accountId, candidate: { state: "accepted", problem: null } }])
    expect(shown).toEqual([TOKEN, NEW_TOKEN])
    expect(logged).toEqual([["info", "sources", "credential replaced", { accountId }]])
    holdsNoCredential(reply, logged, file)
  })

  it("is in use and not saved when the core had it set again and the Keychain cannot seal it", async () => {
    const { client, shown, accounts, vault, storage, file, logged, connection, accountId, name } = await connectedAccount()
    storage.seals = false

    const reply = await accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } })

    expect(reply).toStrictEqual({ ok: true, saved: false, message: expect.stringMatching(NOT_SEALED) })
    await connection.quiet()
    expect(await vault.open(name)).toBe(TOKEN)
    // The core uses it all the same: the check a window asks for next shows the source the new one.
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking)
    expect(shown).toEqual([NEW_TOKEN])
    expect(logged).toEqual([
      ["warn", "vault", "key not sealed", { name, error: "Error" }],
      ["warn", "sources", "credential in use and not sealed", { accountId, error: "Error" }]
    ])
    holdsNoCredential(reply, logged, file)
  })

  it("is given up as unavailable when the core has not answered within 15,000 ms that it had it set again: not at 14,999, and nothing is sealed", async () => {
    const { client, home, shown, ready, accounts, vault, timers, logged, accountId, name } = await connectedAccount()
    const connection = await connectionTo(home)
    const slow = holding(connection.client, "sources.setSecret")
    ready(slow.client)
    await connection.quiet()
    const before = connection.calls.length
    let reply: unknown
    void accounts.replaceCredential({ accountId, secrets: { token: NEW_TOKEN } }).then((answered) => (reply = answered))
    await connection.quiet()

    timers.advance(14_999)
    await connection.quiet()
    expect(reply).toBeUndefined()

    timers.advance(1)
    await connection.quiet()
    expect(reply).toStrictEqual(UNAVAILABLE)
    expect(logged).toEqual([["warn", "sources", "call not answered", { method: "sources.setSecret", waitedMs: 15_000 }]])

    slow.release()
    await connection.quiet()
    // The window was told that nothing came of it: the answer that is in at last is followed by no seal and no offer.
    expect(await vault.open(name)).toBe(TOKEN)
    expect(asked(connection, before)).toStrictEqual([handedOver(accountId, NEW_TOKEN)])
    expect(logged).toHaveLength(1)
    expect(timers.pending()).toBe(0)
    // The core had it set again all the same, and uses it until it is next handed what the vault holds.
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking)
    expect(shown).toEqual([NEW_TOKEN])
  })

  it("puts no credential into an answer or the log", async () => {
    const { home, ready, accounts, storage, file, logged, accountId, name } = await checkedAccount()
    const core = refusing(await connectedAgain(home))
    const connection = noting(core.client)
    ready(connection.client)
    const replies: unknown[] = []
    /** Replaces the credential once the shell has nothing under way, so that a call refused here is the request's own. */
    const replace = async (token: string, refuse: () => void = () => {}): Promise<void> => {
      await connection.quiet()
      refuse()
      replies.push(await accounts.replaceCredential({ accountId, secrets: { token } }))
    }

    await replace(STRANGERS_TOKEN)
    await replace(REFUSED_TOKEN)
    await replace(NEW_TOKEN, () => core.refuse("sources.list", new RpcError("internal", QUOTING)))
    await replace(NEW_TOKEN, () =>
      core.refuse("sources.replaceCredential", new RpcError("conflict", QUOTING, { messageKey: "sources.madeUp" }))
    )
    await replace(NEW_TOKEN, () => core.refuse("sources.replaceCredential", new TypeError(QUOTING)))
    storage.seals = false
    await replace(NEW_TOKEN)
    storage.seals = true
    await replace(NEW_TOKEN)
    await connection.quiet()

    expect(replies).toStrictEqual([
      { ok: false, refused: "other_identity" },
      { ok: false, refused: "auth_failed" },
      { ok: false, error: { code: "internal" } },
      // The core's own words for a refusal are a developer's: a window gets the code, and the key of the words to show.
      { ok: false, error: { code: "conflict", messageKey: "sources.madeUp" } },
      { ok: false, error: { code: "internal" } },
      { ok: true, saved: false, message: expect.stringMatching(NOT_SEALED) },
      TAKEN
    ])
    expect(logged).toEqual([
      ["error", "sources", "call failed", { method: "sources.replaceCredential", error: "TypeError" }],
      ["warn", "vault", "key not sealed", { name, error: "Error" }],
      ["warn", "sources", "credential in use and not sealed", { accountId, error: "Error" }],
      ["info", "sources", "credential replaced", { accountId }]
    ])
    holdsNoCredential(replies, logged, file)
    expect(JSON.stringify([replies, logged])).not.toContain(LABEL)
  })

  // What a form sends goes through the bridge's own check of it to the shell's accounts, and the window then does what the
  // answer has it do: it asks for a check of a credential no source was shown yet, and for none of one the core checked.
  it("is replaced as a window asks it over the bridge, set again or offered, and is shown to the source once either way", async () => {
    const { client, clock, tracker, shown, accounts, vault, file, logged, connection, accountId, name } = await connectedAccount()
    const requests = sourceRequests(accounts)
    /** What a form sends for an account as its row was drawn, with a token as a paste brings it. */
    const sent = (drawn: Account, token: string) => ({
      accountId,
      secrets: typedSecrets(
        drawn.secrets.map(({ slot }) => slot),
        { token: `  ${token} \n` }
      )
    })
    const replaceable = (drawn: Account): unknown => accountControls(drawn)?.buttons.find(({ control }) => control === "replace")

    // Nobody is named yet: the core has the credential set again, and the window asks for the check on the same connection.
    const [unnamed] = await accountsOf(client)
    const setAgain = await requests.replaceCredential(sent(unnamed, NEW_TOKEN))
    expect(setAgain).toStrictEqual(TAKEN)
    expect(afterReply(setAgain, unnamed)).toEqual({ emptied: true, check: true })
    await connection.client.call("sources.check", { accountId })
    const [named] = await listed(client, ([account]) => !account.checking && account.identity !== null)
    expect(shown).toEqual([NEW_TOKEN])

    // Somebody is named: the core checks the offer itself. While it does, the row has the replacement off, and a second is refused.
    tracker.checking({ pauseMs: 1_000 })
    const offering = requests.replaceCredential(sent(named, TOKEN))
    const [checked] = await listed(client, ([account]) => account.candidate?.state === "checking")
    expect(replaceable(named)).toEqual({ control: "replace", off: false })
    expect(replaceable(checked)).toEqual({ control: "replace", off: true })
    expect(await requests.replaceCredential(sent(checked, STRANGERS_TOKEN))).toStrictEqual(CONFLICT)
    await client.call("health", {})
    clock.advance(1_000)
    const offered = await offering
    expect(offered).toStrictEqual(TAKEN)
    expect(afterReply(offered, named)).toEqual({ emptied: true, check: false })
    await connection.quiet()
    const [settled] = await accountsOf(client)
    expect(replaceable(settled)).toEqual({ control: "replace", off: false })

    // Each credential was shown to the source once, and the one refused by the shell never.
    expect(shown).toEqual([NEW_TOKEN, TOKEN])
    expect(await vault.open(name)).toBe(TOKEN)
    holdsNoCredential([setAgain, offered], logged, file)
  })
})
