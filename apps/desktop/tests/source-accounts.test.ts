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
import { sourceAccounts } from "../src/main/sources/accounts"
import { handOverKeys } from "../src/main/vault/handOver"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault } from "../src/main/vault/vault"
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
  return {
    client,
    /** The methods the client has asked for, oldest first. */
    asked: (): string[] => requests.map(({ method }) => method),
    /** Answers the request that was made as the nth, counted from 0, with no account listed. */
    listNone: (nth: number): void => hear(JSON.stringify(buildSuccessResponse(requests[nth].id, { accounts: [] }))),
    /** Answers the request that was made as the nth, counted from 0, with nothing more than that it was done. */
    done: (nth: number): void => hear(JSON.stringify(buildSuccessResponse(requests[nth].id, {}))),
    /** Tells of a change of an account, as the core does of each. */
    changed: (): void => hear(JSON.stringify(buildNotification("sources.changed", { accountIds: [GONE_ACCOUNT] })))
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
      remove: (): void => {}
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
