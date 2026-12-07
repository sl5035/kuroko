import fs from "node:fs"
import path from "node:path"
import { connectCore, homePaths } from "@kuroko/core/client"
import { ScriptedSource } from "@kuroko/core/testing"
import { RpcError, sourceSecretName, type Client, type MethodResult, type SecretName } from "@kuroko/protocol"
import { describe, expect, it, onTestFinished } from "vitest"
import { handOverKeys, type KeyHandOver } from "../src/main/vault/handOver"
import { keychainBox } from "../src/main/vault/secretBox"
import { Vault } from "../src/main/vault/vault"
import type { CoreState, CoreStateReason } from "../src/shared/types"
import { ownTempHome, ownTestCore } from "./ownTestCore"

const OPENAI_KEY = "sk-made-up-openai-key-to-hand-over"
const DEEPGRAM_KEY = "made-up-deepgram-key-to-hand-over"
const TOKEN = "made-up-token-of-a-source-to-hand-over"
const OTHER_TOKEN = "made-up-token-sealed-in-its-place"

/** An account as a core lists it. */
type Account = MethodResult<"sources.list">["accounts"][number]

/**
 * Stands in for Electron's safeStorage. `opens` is the test's to turn off, and `openings` counts the openings asked for.
 * `holdOpening(n)` makes the nth opening asked for from then on wait for `release()`, and resolves once it was asked for.
 * `holdOpeningOf(text)` does so for the opening of what was sealed from that text, however many are asked for before it.
 */
function standInStorage() {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  let untilHeld = 0
  let heldText: string | null = null
  let asked = (): void => {}
  let release = (): void => {}
  let gate: Promise<void> | null = null
  /** Shuts the gate an opening is held at, and resolves once that opening was asked for. */
  const hold = (): Promise<void> => {
    gate = new Promise((resolve) => {
      release = resolve
    })
    return new Promise((resolve) => {
      asked = resolve
    })
  }
  const storage = {
    opens: true,
    openings: 0,
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    encryptStringAsync: (value: string) => Promise.resolve(flipped(Buffer.from(value))),
    async decryptStringAsync(sealed: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      storage.openings += 1
      const result = flipped(sealed).toString()
      if (gate !== null && (heldText === null ? --untilHeld <= 0 : result === heldText)) {
        asked()
        await gate
      }
      if (!storage.opens) throw new Error("made-up failure of the Keychain")
      return { result, shouldReEncrypt: false }
    },
    holdOpening(nth: number): Promise<void> {
      untilHeld = nth
      heldText = null
      return hold()
    },
    holdOpeningOf(text: string): Promise<void> {
      heldText = text
      return hold()
    },
    release(): void {
      gate = null
      release()
    }
  }
  return storage
}

type Listener = (state: CoreState, reason: CoreStateReason) => void

/**
 * The core's supervisor, as much as the hand-over uses: the connection it has while the core is ready, which the test
 * gives it and takes away, and its listeners, told in the order they came as the supervisor tells them.
 */
function supervised() {
  const listeners: Listener[] = []
  const core = {
    client: null as Pick<Client, "call"> | null,
    onChange: (listener: Listener): void => void listeners.push(listener)
  }
  const tell = (client: Pick<Client, "call"> | null, state: CoreState, reason: CoreStateReason): void => {
    core.client = client
    for (const listener of listeners) listener(state, reason)
  }
  return {
    core,
    ready: (client: Pick<Client, "call">): void => tell(client, "ready", "connected"),
    connectionLost: (): void => tell(null, "starting", "connection_lost")
  }
}

/** A vault on a file of the test's own and the hand-over of its keys, with what both wrote to the log. */
function handingOver(supervisor = supervised()) {
  const storage = standInStorage()
  const logged: unknown[][] = []
  const logger = { warn: (...line: unknown[]) => void logged.push(line) }
  const file = path.join(ownTempHome().home, "vault.json")
  const vault = new Vault(file, { box: keychainBox(storage), logger })
  const start = (): KeyHandOver => handOverKeys({ vault, core: supervisor.core, logger })
  return { ...supervisor, vault, file, storage, logged, start }
}

/** The names a core says it holds a key under. It answers after everything sent to it before on the same connection. */
async function heldBy(client: Pick<Client, "call">): Promise<SecretName[]> {
  const { secrets } = await client.call("secrets.status", {})
  return secrets.filter(({ set }) => set).map(({ name }) => name)
}

/** A second connection to a core, as the supervisor makes one when the first was lost. It is closed with the test. */
async function connectedAgain(home: string): Promise<Client> {
  const client = await connectCore({ socketPath: homePaths(home).socket, client: "kuroko-shell-test" })
  onTestFinished(() => client.close())
  return client
}

/** A connection whose every call fails as a lost one's does, with a message that must reach no log. */
function failingClient(): Pick<Client, "call"> {
  return { call: () => Promise.reject(new RpcError("unavailable", `secrets.set was not sent: made-up message with ${OPENAI_KEY}`)) }
}

/**
 * A connection with no core behind it, which keeps each call made on it, in the order they were made. It answers each,
 * or fails each as a connection does that has closed.
 */
function recordingClient({ closed = false } = {}) {
  const sent: Array<[string, unknown]> = []
  const call = async (method: string, params: unknown): Promise<void> => {
    sent.push([method, params])
    if (closed) throw new RpcError("unavailable", `${method} was not sent: the connection is closed`)
  }
  return { sent, client: { call } as unknown as Pick<Client, "call"> }
}

/**
 * A connection to a core that notes each call made on it, in the order they were made. `quiet()` resolves once every call
 * was answered and a turn of the event loop has brought no other: the hand-over then has nothing under way, or waits on the Keychain.
 */
function noting(client: Client) {
  const calls: Array<[string, unknown]> = []
  const answered: Promise<unknown>[] = []
  const noted: Pick<Client, "call"> = {
    call(method, params, options) {
      calls.push([method, params])
      const answer = client.call(method, params, options)
      // What the core refuses is for whoever called to hear: here a refusal ends the wait like an answer.
      answered.push(answer.catch(() => {}))
      return answer
    }
  }
  const quiet = async (): Promise<void> => {
    let seen = -1
    while (seen !== calls.length) {
      seen = calls.length
      await Promise.all(answered)
      await new Promise((resolve) => setImmediate(resolve))
    }
  }
  return { client: noted, calls, quiet }
}

/**
 * A core that reads a scripted source in the fixture's place, with one account of it that was made over the test's own
 * connection. `name` is the name the vault seals that account's one secret under.
 */
async function withAccount() {
  const tracker = new ScriptedSource()
  const testCore = await ownTestCore({ devMethods: true, connectors: tracker.registry })
  const { accountId } = await testCore.client.call("sources.connect", { source: "fixture" })
  return { ...testCore, tracker, accountId, name: sourceSecretName(accountId, "token") }
}

/** Whether a core holds each secret of an account, by slot. It answers after everything sent to it before on the same connection. */
async function secretsOf(client: Pick<Client, "call">, accountId: string): Promise<Account["secrets"] | undefined> {
  const { accounts } = await client.call("sources.list", {})
  return accounts.find((account) => account.accountId === accountId)?.secrets
}

/** Resolves with the core's accounts once `wanted` holds of them: asked now, and again at each change the core tells. */
function listed(client: Client, wanted: (accounts: Account[]) => boolean): Promise<Account[]> {
  return new Promise((resolve, reject) => {
    const ask = (): void =>
      void client.call("sources.list", {}).then(({ accounts }) => {
        if (!wanted(accounts)) return
        stop()
        resolve(accounts)
      }, reject)
    const stop = client.on("sources.changed", ask)
    ask()
  })
}

// No stand-in for the core here: a whole core on a folder of the test's own, asked what it holds over its own socket.
describe("the vault's keys and a core that becomes ready", () => {
  it("are all handed to it, and it holds no key the vault lacks", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start, logged } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    expect(await heldBy(client)).toEqual([])

    ready(client)
    await keys.handedOver(client)

    expect(await heldBy(client)).toEqual(["openai.apiKey", "deepgram.apiKey"])
    expect(logged).toEqual([])
  })

  it("are handed to the core that is started in its place, which has none", async () => {
    const first = await ownTestCore()
    const second = await ownTestCore()
    const { vault, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    ready(first.client)
    await keys.handedOver(first.client)
    expect(await heldBy(first.client)).toEqual(["openai.apiKey"])

    ready(second.client)
    await keys.handedOver(second.client)

    expect(await heldBy(second.client)).toEqual(["openai.apiKey"])
  })

  it("are handed to a core that was ready before the hand-over was set up", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start } = handingOver()
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    ready(client)

    start()
    // Nobody waits for the hand-over here: that would begin one by itself. The stand-in Keychain answers within the
    // turn, so the key has been sent by the next one.
    await new Promise((resolve) => setImmediate(resolve))

    expect(await heldBy(client)).toEqual(["deepgram.apiKey"])
  })

  // A meeting is carried on in a core that is started again, and the core needs the meeting's key to take it.
  it("are sent before whoever waits for the hand-over asks anything", async () => {
    const { client } = await ownTestCore()
    const { vault, storage, ready, start } = handingOver()
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    let settled = false
    void storage.holdOpening(1)

    ready(client)
    const waited = keys.handedOver(client).then(() => (settled = true))
    // The Keychain has not opened the key yet: the core holds none, and whoever waits is still waiting.
    expect(await heldBy(client)).toEqual([])
    expect(settled).toBe(false)

    storage.release()
    await waited
    expect(await heldBy(client)).toEqual(["deepgram.apiKey"])
  })

  it("leave out one that cannot be opened: the core holds none under that name, and the log names the key", async () => {
    const { client } = await ownTestCore()
    const { vault, storage, ready, start, logged } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    storage.opens = false

    ready(client)
    await keys.handedOver(client)

    expect(await heldBy(client)).toEqual([])
    expect(logged).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
  })
})

describe("a key that is saved or removed in the vault", () => {
  it("is handed to a ready core at once, and forgotten by it at once", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start } = handingOver()
    const keys = start()
    ready(client)
    await keys.handedOver(client)

    await vault.set("openai.apiKey", OPENAI_KEY)
    expect(await heldBy(client)).toEqual(["openai.apiKey"])
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    expect(await heldBy(client)).toEqual(["openai.apiKey", "deepgram.apiKey"])

    vault.remove("openai.apiKey")
    expect(await heldBy(client)).toEqual(["deepgram.apiKey"])
  })

  it("is sent to no core while none is ready, and handed over when one is", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, connectionLost, start, logged } = handingOver()
    const keys = start()
    ready(client)
    await keys.handedOver(client)
    connectionLost()

    await vault.set("openai.apiKey", OPENAI_KEY)
    expect(await heldBy(client)).toEqual([])

    ready(client)
    await keys.handedOver(client)
    expect(await heldBy(client)).toEqual(["openai.apiKey"])
    expect(logged).toEqual([])
  })

  // The core's process lived on and holds the key in memory: only a new process starts with none.
  it("is forgotten by a core that outlived its connection, when it was removed while that core could not be reached", async () => {
    const { client, home } = await ownTestCore()
    const { vault, ready, connectionLost, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    ready(client)
    await keys.handedOver(client)
    connectionLost()

    vault.remove("openai.apiKey")
    expect(await heldBy(client)).toEqual(["openai.apiKey", "deepgram.apiKey"])

    const again = await connectedAgain(home)
    ready(again)
    await keys.handedOver(again)
    expect(await heldBy(again)).toEqual(["deepgram.apiKey"])
  })

  // Until that core is told, it answers with the key that was removed, and the Keychain may be long over the others.
  it("is forgotten by a core that outlived its connection before any key is opened for it, within the supervisor's own call", async () => {
    const { vault, ready, connectionLost, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    const earlier = recordingClient()
    ready(earlier.client)
    await keys.handedOver(earlier.client)
    connectionLost()
    vault.remove("openai.apiKey")
    // Removed and saved again: under this name there is a key to send, and none to forget.
    vault.remove("deepgram.apiKey")
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    const { sent, client } = recordingClient()
    ready(client)
    // Nothing was awaited yet: no window's question can have reached the core before this.
    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: null }]])

    await keys.handedOver(client)
    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: null }],
      ["secrets.set", { name: "deepgram.apiKey", value: DEEPGRAM_KEY }]
    ])
  })

  // What a core holds is what the vault opens: a key that no longer opens is as good as not set, there as in a new core.
  it("is forgotten by a core that outlived its connection when it was saved since the app started and no longer opens", async () => {
    const { client, home } = await ownTestCore()
    const { vault, storage, ready, connectionLost, start } = handingOver()
    const keys = start()
    ready(client)
    await keys.handedOver(client)
    await vault.set("openai.apiKey", OPENAI_KEY)
    expect(await heldBy(client)).toEqual(["openai.apiKey"])
    connectionLost()
    storage.opens = false

    const again = await connectedAgain(home)
    ready(again)
    await keys.handedOver(again)

    expect(await heldBy(again)).toEqual([])
  })

  // A name that is gone is left out of the hand-over, which goes on to the names after it.
  it("is forgotten by a core that outlived its connection when it no longer opens, also after a key that was removed", async () => {
    const { vault, storage, ready, connectionLost, start } = handingOver()
    const keys = start()
    const earlier = recordingClient()
    ready(earlier.client)
    await keys.handedOver(earlier.client)
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    connectionLost()
    vault.remove("openai.apiKey")
    storage.opens = false

    const { sent, client } = recordingClient()
    ready(client)
    await keys.handedOver(client)

    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: null }],
      ["secrets.set", { name: "deepgram.apiKey", value: null }]
    ])
  })

  // The hand-over leaves out a name that is gone, so the word it begins with is all such a core is told of that key.
  it("is forgotten by a core that outlived its connection, and so is every other key that was removed meanwhile", async () => {
    const { vault, ready, connectionLost, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    const earlier = recordingClient()
    ready(earlier.client)
    await keys.handedOver(earlier.client)
    connectionLost()
    vault.remove("openai.apiKey")
    vault.remove("deepgram.apiKey")

    const { sent, client } = recordingClient()
    ready(client)
    await keys.handedOver(client)

    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: null }],
      ["secrets.set", { name: "deepgram.apiKey", value: null }]
    ])
  })
})

describe("a key that could not be handed over", () => {
  it("is logged by its name and the error's code alone, and handed over the next time the core is ready", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start, logged } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const failing = failingClient()

    ready(failing)
    await keys.handedOver(failing)
    // The core's answer takes turns of the event loop to come, and the call that failed was over within the first.
    expect(await heldBy(client)).toEqual([])
    expect(logged).toEqual([["vault", "key not handed over", { name: "openai.apiKey", error: "unavailable" }]])

    ready(client)
    await keys.handedOver(client)
    expect(await heldBy(client)).toEqual(["openai.apiKey"])
    expect(JSON.stringify(logged)).not.toContain(OPENAI_KEY)
  })

  it("is logged likewise when it is a change that fails, and the change is not lost", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start, logged } = handingOver()
    const keys = start()
    const failing = failingClient()
    ready(failing)
    await keys.handedOver(failing)

    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    expect(await heldBy(client)).toEqual([])
    expect(logged).toEqual([["vault", "key not handed over", { name: "deepgram.apiKey", error: "unavailable" }]])

    ready(client)
    await keys.handedOver(client)
    expect(await heldBy(client)).toEqual(["deepgram.apiKey"])
  })
})

describe("what the hand-over sends", () => {
  it("is secrets.set for each key and nothing else, on the connection the supervisor has", async () => {
    const { sent, client } = recordingClient()
    const { vault, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()

    ready(client)
    await keys.handedOver(client)
    expect(sent).toHaveLength(1)
    // A change is sent before the save that made it resolves, or the removal returns: nothing is put off to a later turn.
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    expect(sent).toHaveLength(2)
    vault.remove("openai.apiKey")
    expect(sent).toHaveLength(3)

    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }],
      ["secrets.set", { name: "deepgram.apiKey", value: DEEPGRAM_KEY }],
      ["secrets.set", { name: "openai.apiKey", value: null }]
    ])
  })
})

// The meeting's controller waits for this before it asks a core for a session, which a core without its key refuses.
describe("the wait for a connection's keys", () => {
  it("resolves for the supervisor's connection once it was sent every key", async () => {
    const { client } = await ownTestCore()
    const { vault, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    ready(client)

    await keys.handedOver(client)

    expect(await heldBy(client)).toEqual(["openai.apiKey", "deepgram.apiKey"])
  })

  // Whoever hears of a ready core before the hand-over does may ask at once: no order of listeners is counted on.
  it("begins the hand-over itself for a connection the supervisor has and it was not told of", async () => {
    const { client } = await ownTestCore()
    const { vault, core, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    core.client = client

    await keys.handedOver(client)

    expect(await heldBy(client)).toEqual(["openai.apiKey", "deepgram.apiKey"])
  })

  // The hand-over begun last is an earlier connection's, and over: it says nothing of the keys of one that came since.
  it("begins the hand-over itself for such a connection also after another was handed the keys", async () => {
    const { vault, core, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const earlier = recordingClient()
    ready(earlier.client)
    await keys.handedOver(earlier.client)
    const { sent, client } = recordingClient()
    core.client = client

    await keys.handedOver(client)

    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }]])
  })

  it("has nothing to wait for on a connection that is not the supervisor's", async () => {
    const { vault, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const own = recordingClient()
    const other = recordingClient()
    ready(own.client)

    await keys.handedOver(other.client)
    expect(other.sent).toEqual([])

    // The key goes to the supervisor's connection alone.
    await keys.handedOver(own.client)
    expect(own.sent).toHaveLength(1)
    expect(other.sent).toEqual([])
  })

  it("sends each key once however often it is asked", async () => {
    const { vault, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    const { sent, client } = recordingClient()
    ready(client)

    await keys.handedOver(client)
    await keys.handedOver(client)

    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }],
      ["secrets.set", { name: "deepgram.apiKey", value: DEEPGRAM_KEY }]
    ])
  })
})

// Opening a key takes a turn of the Keychain, so a key can change, and a connection go, while a hand-over is under way.
describe("a hand-over that is under way", () => {
  it("sends a key that was replaced while it was opening the old one as the new one, and never the old", async () => {
    const replacement = "sk-made-up-openai-key-saved-in-its-place"
    const { vault, storage, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const { sent, client } = recordingClient()
    // The first opening is of the names the vault holds, and the second the hand-over's own of the key.
    const opening = storage.holdOpening(2)
    ready(client)
    await opening

    await vault.set("openai.apiKey", replacement)
    storage.release()
    await keys.handedOver(client)

    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: replacement }]])
  })

  // Saved since the hand-over was set up, the name has changed once already: only a count of its changes tells the next one.
  it("sends the newest key alone when one that had changed before was replaced again while it was being opened", async () => {
    const replacement = "sk-made-up-openai-key-saved-in-its-place"
    const { vault, storage, ready, start } = handingOver()
    const keys = start()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const { sent, client } = recordingClient()
    const opening = storage.holdOpening(2)
    ready(client)
    await opening

    await vault.set("openai.apiKey", replacement)
    storage.release()
    await keys.handedOver(client)

    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: replacement }]])
  })

  // A removal counts as a change like a save: or the key that was being opened would follow the word to forget it.
  it("sends the word to forget a key alone when one that had changed before was removed while it was being opened", async () => {
    const { vault, storage, ready, start } = handingOver()
    const keys = start()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const { sent, client } = recordingClient()
    const opening = storage.holdOpening(2)
    ready(client)
    await opening

    vault.remove("openai.apiKey")
    storage.release()
    await keys.handedOver(client)

    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: null }]])
  })

  // The word to forget that key was sent as it was removed, so the hand-over has nothing to say of it and goes on.
  it("leaves out a key that was removed while the names were being read, and sends the keys after it", async () => {
    const { vault, storage, ready, start } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const keys = start()
    const { sent, client } = recordingClient()
    const opening = storage.holdOpening(1)
    ready(client)
    await opening

    vault.remove("openai.apiKey")
    storage.release()
    await keys.handedOver(client)

    expect(sent).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: null }],
      ["secrets.set", { name: "deepgram.apiKey", value: DEEPGRAM_KEY }]
    ])
  })

  it.each([
    ["the names were being read", 1],
    ["a key was being opened", 2]
  ])("stops when the supervisor lets go of the connection while %s", async (_when, nth) => {
    const { vault, storage, ready, connectionLost, start, logged } = handingOver()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const { sent, client } = recordingClient({ closed: true })
    const opening = storage.holdOpening(nth)
    ready(client)
    await opening

    connectionLost()
    storage.release()
    await keys.handedOver(client)
    // A call on the closed connection would have failed by now, and left a line in the log that names the key.
    await new Promise((resolve) => setImmediate(resolve))

    expect(sent).toEqual([])
    expect(logged).toEqual([])
    // The opening that was held is the last one asked for: no key is opened for a connection that has gone.
    expect(storage.openings).toBe(nth)
  })

  // The vault answers null where it cannot open, so nothing is known to fail: a meeting waits on this all the same.
  it("is logged by the error's name when it fails, and whoever waits for it is let go", async () => {
    const supervisor = supervised()
    const logged: unknown[][] = []
    const logger = { warn: (...line: unknown[]) => void logged.push(line) }
    const vault = {
      names: () => Promise.reject(new TypeError(`made-up failure that quotes ${OPENAI_KEY}`)),
      held: () => [],
      open: () => Promise.resolve(null),
      onChange: () => {}
    }
    const keys = handOverKeys({ vault, core: supervisor.core, logger })
    const { sent, client } = recordingClient()

    supervisor.ready(client)
    await keys.handedOver(client)

    expect(sent).toEqual([])
    expect(logged).toEqual([["vault", "keys not handed over", { error: "TypeError" }]])
  })

  // Nobody waits on that part, and nothing is known to fail in it either: what does is logged, and thrown at nobody.
  it("is logged by the error's name when it fails at the secrets of sources' accounts, once the keys were sent", async () => {
    const supervisor = supervised()
    const logged: unknown[][] = []
    const logger = { warn: (...line: unknown[]) => void logged.push(line) }
    const vault = {
      names: () => Promise.resolve<SecretName[]>(["openai.apiKey"]),
      held: (): string[] => {
        throw new TypeError(`made-up failure that quotes ${TOKEN}`)
      },
      open: () => Promise.resolve(OPENAI_KEY),
      onChange: () => {}
    }
    const keys = handOverKeys({ vault, core: supervisor.core, logger })
    const { sent, client } = recordingClient()

    supervisor.ready(client)
    await keys.handedOver(client)
    await new Promise((resolve) => setImmediate(resolve))

    expect(sent).toEqual([["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }]])
    expect(logged).toEqual([["vault", "keys not handed over", { error: "TypeError" }]])
  })
})

// A core keeps the secret of a source's account in memory, as it keeps a key: it is handed each one the vault's file holds.
describe("a secret of a source's account", () => {
  it("is handed to a core that becomes ready, after the keys", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, ready, start, logged } = handingOver()
    // Sealed first, so that the file holds it before the key.
    await vault.set(name, TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const connection = noting(client)

    ready(connection.client)
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }],
      ["sources.setSecret", { accountId, slot: "token", value: TOKEN }]
    ])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: true }])
    expect(logged).toEqual([])
  })

  it("is handed to a ready core as the vault seals it, before the seal's promise resolves", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, ready, start } = handingOver()
    const keys = start()
    const connection = noting(client)
    ready(connection.client)
    await keys.handedOver(connection.client)
    await connection.quiet()

    await vault.set(name, TOKEN)
    // Nothing was awaited since the seal's promise resolved: the call was made before it did.
    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: TOKEN }]])

    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: true }])
  })

  it("is sent to no core while none is ready, and handed over when one is", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, ready, connectionLost, start, logged } = handingOver()
    const keys = start()
    const connection = noting(client)
    ready(connection.client)
    await keys.handedOver(connection.client)
    connectionLost()

    await vault.set(name, TOKEN)
    expect(connection.calls).toEqual([])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: false }])

    ready(connection.client)
    await keys.handedOver(connection.client)
    await connection.quiet()
    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: TOKEN }]])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: true }])
    expect(logged).toEqual([])
  })

  // A core forgets a source's secret with its account and never alone, and it would refuse a key under such a name.
  it("is told to no core when it is removed: no call is made", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, ready, connectionLost, start, logged } = handingOver()
    const keys = start()
    const connection = noting(client)
    ready(connection.client)
    await keys.handedOver(connection.client)
    await vault.set(name, TOKEN)

    vault.remove(name)
    await connection.quiet()
    // Nor is the next connection told to forget it, as it would be told of a key that was removed.
    connectionLost()
    const later = noting(client)
    ready(later.client)
    await keys.handedOver(later.client)
    await later.quiet()

    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: TOKEN }]])
    expect(later.calls).toEqual([])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: true }])
    expect(logged).toEqual([])
  })

  it("of an account that is gone is refused by the core, and logged by its name and the code alone", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, ready, start, logged } = handingOver()
    await vault.set(name, TOKEN)
    await client.call("sources.remove", { accountId })
    const keys = start()
    const connection = noting(client)

    ready(connection.client)
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: TOKEN }]])
    expect(logged).toEqual([["vault", "key not handed over", { name, error: "not_found" }]])
    expect(JSON.stringify(logged)).not.toContain(TOKEN)
  })

  // The vault and such a core can hold different secrets: one the core took into use may not have been sealed.
  it("that differs from what a core that outlived its connection holds is refused once a check has named who the account acts as, and the core keeps its own", async () => {
    const { client, home, tracker, accountId, name } = await withAccount()
    // The source knows the first secret alone: a check that showed it any other would not pass.
    tracker.checks((secrets, passed) => (secrets.token === TOKEN ? passed : { ...passed, problem: "auth_failed", identity: null }))
    const { vault, ready, connectionLost, start, logged } = handingOver()
    const keys = start()
    ready(client)
    await keys.handedOver(client)
    await vault.set(name, TOKEN)
    await client.subscribe(["sources.changed"])
    await client.call("sources.check", { accountId })
    await listed(client, ([account]) => !account.checking)
    connectionLost()
    await vault.set(name, OTHER_TOKEN)

    const again = noting(await connectedAgain(home))
    ready(again.client)
    await keys.handedOver(again.client)
    await again.quiet()

    expect(again.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: OTHER_TOKEN }]])
    expect(logged).toEqual([["vault", "key not handed over", { name, error: "conflict" }]])
    expect(JSON.stringify(logged)).not.toContain(OTHER_TOKEN)
    // Checked once more, the account shows its source the secret the core held all along.
    await client.call("sources.check", { accountId })
    const [account] = await listed(client, ([checked]) => !checked.checking)
    expect(account).toMatchObject({ identity: { name: "Scripted Person" }, check: { error: null, answer: { problem: null } } })
    expect(tracker.calls.map((call) => call.method)).toEqual(["check", "check"])
  })

  it("is sent as the new one alone when it was replaced while the pass was opening the old one", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, storage, ready, start } = handingOver()
    await vault.set(name, TOKEN)
    const keys = start()
    const connection = noting(client)
    const opening = storage.holdOpeningOf(TOKEN)
    ready(connection.client)
    await opening

    await vault.set(name, OTHER_TOKEN)
    storage.release()
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: OTHER_TOKEN }]])
  })

  it("is not sent by the pass when it was dropped while the pass was opening it", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, storage, ready, start } = handingOver()
    await vault.set(name, TOKEN)
    const keys = start()
    const connection = noting(client)
    const opening = storage.holdOpeningOf(TOKEN)
    ready(connection.client)
    await opening

    vault.remove(name)
    storage.release()
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: false }])
  })

  it("under a name this build cannot read is never opened and never sent", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, file, storage, ready, start, logged } = handingOver()
    await vault.set(name, TOKEN)
    // A slot of a later build's for the same account, and a key of one: each looks like a seal, so the Keychain would be asked.
    const sealed = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>
    fs.writeFileSync(file, JSON.stringify({ [`source.${accountId}.newSlot`]: "enc:bGF0ZXI=", ...sealed, "other.apiKey": "enc:b3RoZXI=" }))
    const keys = start()
    const connection = noting(client)

    ready(connection.client)
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([["sources.setSecret", { accountId, slot: "token", value: TOKEN }]])
    // The one opening is of the account's own secret.
    expect(storage.openings).toBe(1)
    expect(logged).toEqual([])
  })

  // A meeting that is carried on waits for the keys: each source's secret costs a turn of the Keychain it has no use for.
  it("is sent after the keys, and holds nobody who waits for the keys", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, storage, ready, start } = handingOver()
    const keys = start()
    // Sealed since the hand-over was set up: the keys' part of a hand-over looks at every name that changed, and must pass this one over.
    await vault.set(name, TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)
    const connection = noting(client)
    const opening = storage.holdOpeningOf(TOKEN)

    ready(connection.client)
    await keys.handedOver(connection.client)
    await opening
    // The Keychain has not opened the secret yet: the core holds the key and no more, and nobody is waiting.
    const sentByThen = [...connection.calls]
    const heldByThen = [await heldBy(client), await secretsOf(client, accountId)]
    storage.release()
    await connection.quiet()

    expect(sentByThen).toEqual([["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }]])
    expect(heldByThen).toEqual([["openai.apiKey"], [{ slot: "token", held: false }]])
    expect(connection.calls).toEqual([
      ["secrets.set", { name: "openai.apiKey", value: OPENAI_KEY }],
      ["sources.setSecret", { accountId, slot: "token", value: TOKEN }]
    ])
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: true }])
  })

  it("is sent to no connection the supervisor let go of while the keys were handed over", async () => {
    const { client, accountId, name } = await withAccount()
    const { vault, storage, ready, connectionLost, start, logged } = handingOver()
    await vault.set(name, TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)
    const keys = start()
    const connection = noting(client)
    // The first opening is of the names the vault holds, and the second the hand-over's own of the key.
    const opening = storage.holdOpening(2)
    ready(connection.client)
    await opening

    connectionLost()
    storage.release()
    await keys.handedOver(connection.client)
    await connection.quiet()

    expect(connection.calls).toEqual([])
    // The key's two openings are all there were: no secret is opened for a connection that has gone.
    expect(storage.openings).toBe(2)
    expect(await secretsOf(client, accountId)).toEqual([{ slot: "token", held: false }])
    expect(logged).toEqual([])
  })
})
