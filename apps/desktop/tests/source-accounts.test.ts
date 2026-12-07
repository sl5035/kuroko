import fs from "node:fs"
import path from "node:path"
import { ScriptedSource } from "@kuroko/core/testing"
import {
  buildNotification,
  buildSuccessResponse,
  createClient,
  RpcError,
  sourceSecretName,
  type Client,
  type MethodName
} from "@kuroko/protocol"
import { describe, expect, it } from "vitest"
import { sourceRequests } from "../src/main/bridge/sources"
import { sourceAccounts } from "../src/main/sources/accounts"
import { handOverKeys } from "../src/main/vault/handOver"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault, VaultError } from "../src/main/vault/vault"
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

type Listener = (state: CoreState, reason: CoreStateReason) => void

/**
 * The core's supervisor, as much as the accounts use: the connection it has while the core is ready, which the test gives
 * it, and its listeners, told in the order they came as the supervisor tells them. It has one connection at a time: the one
 * before is closed as the next becomes ready, and still open once it was asked to stop, as the supervisor's is.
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
    stopped: (): void => tell(null, "stopped", "stop_requested")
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

/**
 * The shell's part in the accounts of sources, set up in the shell's own order: a vault on a file of the test's own, the
 * hand-over of what it holds, and the accounts. `handOver: false` leaves the hand-over out: a core is then handed nothing.
 */
function shell({ handOver = true, supervisor = supervised() } = {}) {
  const storage = standInStorage()
  const { logged, logger } = collectingLogger()
  const file = path.join(ownTempHome().home, "vault.json")
  const vault = new Vault(file, { box: keychainBox(storage), logger })
  const timers = manualTimers()
  if (handOver) handOverKeys({ vault, core: supervisor.core, logger })
  const accounts = sourceAccounts({ vault, core: supervisor.core, setTimer: timers.setTimer, logger })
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
    streams: [],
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

/** A core that reads a scripted source in the fixture's place and runs no account yet. */
async function emptyCore() {
  const tracker = new ScriptedSource()
  const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
  return { client, home }
}

/** That core with the shell beside it, whose connection to it was made ready and has nothing more under way. */
async function readyShell() {
  const { client, home } = await emptyCore()
  const made = shell()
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
      set: (): Promise<void> => Promise.resolve()
    }
    sourceAccounts({ vault, core: supervisor.core, setTimer: manualTimers().setTimer, logger })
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

  it("is gone from the core, and its credential from the vault", async () => {
    const tracker = new ScriptedSource()
    const { client, home } = await ownTestCore({ devMethods: true, connectors: tracker.registry })
    const { accountId } = await client.call("sources.connect", { source: "fixture", label: LABEL })
    const name = sourceSecretName(accountId, "token")
    const { ready, accounts, vault, logged } = shell()
    await vault.set(name, TOKEN)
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
    const { ready, accounts, vault, logged } = shell({ handOver: false })
    const core = scriptedConnection()
    ready(core.client)
    core.listNone(1)
    await turn()
    // Another account's credential and a key, which no look takes here: the core tells of nothing.
    const other = sourceSecretName("01JABCDEFGHJKMNPQRSTVWXYZ1", "token")
    await vault.set(GONE, TOKEN)
    await vault.set(other, OTHER_TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)

    const removing = accounts.remove({ accountId: GONE_ACCOUNT })
    core.done(2)

    expect(await removing).toStrictEqual({ ok: true })
    expect(vault.held()).toEqual([other, "openai.apiKey"])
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
    const notDropped = ["warn", "sources", "credential not dropped", { name, error: "EISDIR" }]
    // Tried as the core answered, and once more in the look that the removal's event asked for.
    expect(logged).toEqual([notDropped, ["info", "sources", "account removed", { accountId }], notDropped])

    fs.rmdirSync(`${file}.tmp`)
    // Any change the core tells of has its accounts looked at again.
    await client.call("sources.connect", { source: "fixture" })
    await connection.quiet()

    expect(vault.held()).toEqual([])
    expect(logged).toHaveLength(3)
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  it("is removed while the vault's file cannot be read, and that file is left as it was written", async () => {
    const { client, home, accountId, name } = await withAccount()
    const { ready, accounts, file, logged } = shell()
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
    // Whoever asked the vault what its file holds was told that it cannot be read, and the accounts said nothing of a drop.
    expect(logged).toContainEqual(["warn", "vault", "file not read", { error: "not_a_vault" }])
    expect(logged.filter(([, scope]) => scope === "sources")).toEqual([["info", "sources", "account removed", { accountId }]])
  })
})

// The core makes the account first, and the vault seals its credential then: one that cannot be sealed leaves no account.
describe("an account of a source that the shell connects", () => {
  const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/
  const NOT_SEALED = /^The credential was not saved: .*Keychain.*then try again\.$/
  /** The calls made on a connection but for the listings, which follow the core's events in whatever number. */
  const asked = (connection: { calls: Array<[string, unknown]> }, from = 0): Array<[string, unknown]> =>
    connection.calls.slice(from).filter(([method]) => method !== "sources.list")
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
      set(name: string): Promise<void> {
        sealed.add(name)
        return Promise.reject(new VaultError("made-up words of the vault"))
      }
    }
    const accounts = sourceAccounts({ vault, core: supervisor.core, setTimer: manualTimers().setTimer, logger })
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
    const vault = { held: (): string[] => [], remove: (): void => {}, set: (): Promise<void> => Promise.reject(failure) }
    const accounts = sourceAccounts({ vault, core: supervisor.core, setTimer: manualTimers().setTimer, logger })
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
