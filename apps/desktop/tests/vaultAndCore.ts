import { connectCore, homePaths } from "@kuroko/core/client"
import { ScriptedSource } from "@kuroko/core/testing"
import { sourceSecretName, type Client, type MethodResult } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { ownTestCore } from "./ownTestCore"

/** An account as a core lists it. */
export type Account = MethodResult<"sources.list">["accounts"][number]

/** Stands in for Electron's safeStorage. `opens` and `seals` are the test's to turn off, and `openings` counts the openings asked for. */
export function standInStorage() {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  // What waits at the gate while it is shut: the openings from the nth on, the opening of one text, or the seal of one.
  let held: { opening: number } | { openingOf: string } | { sealOf: string } | null = null
  let asked = (): void => {}
  let release = (): void => {}
  let gate = Promise.resolve()
  /** Shuts the gate for what is held at it, and resolves once that was asked for. */
  const hold = (what: NonNullable<typeof held>): Promise<void> => {
    held = what
    gate = new Promise((resolve) => {
      release = resolve
    })
    return new Promise((resolve) => {
      asked = resolve
    })
  }
  const storage = {
    opens: true,
    seals: true,
    openings: 0,
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    async encryptStringAsync(value: string): Promise<Buffer> {
      if (held !== null && "sealOf" in held && held.sealOf === value) {
        asked()
        await gate
      }
      if (!storage.seals) throw new Error("made-up failure of the Keychain")
      return flipped(Buffer.from(value))
    },
    async decryptStringAsync(sealed: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      storage.openings += 1
      const result = flipped(sealed).toString()
      if (held !== null && ("opening" in held ? --held.opening <= 0 : "openingOf" in held && held.openingOf === result)) {
        asked()
        await gate
      }
      if (!storage.opens) throw new Error("made-up failure of the Keychain")
      return { result, shouldReEncrypt: false }
    },
    /** Makes the nth opening asked for from then on wait for `release()`, and resolves once it was asked for. */
    holdOpening: (nth: number): Promise<void> => hold({ opening: nth }),
    /** Makes the opening of what was sealed from a text wait for `release()`, and resolves once it was asked for. */
    holdOpeningOf: (text: string): Promise<void> => hold({ openingOf: text }),
    /** Makes the seal of a text wait for `release()`, and resolves once it was asked for. */
    holdSealOf: (text: string): Promise<void> => hold({ sealOf: text }),
    release(): void {
      held = null
      release()
    }
  }
  return storage
}

/** A second connection to a core, as the supervisor makes one when the first was lost. It is closed with the test. */
export async function connectedAgain(home: string): Promise<Client> {
  const client = await connectCore({ socketPath: homePaths(home).socket, client: "kuroko-shell-test" })
  onTestFinished(() => client.close())
  return client
}

/**
 * A connection to a core that notes each call made on it in order, a subscription as the call it is. `quiet()` resolves once every call
 * was answered and a turn of the event loop brought no other: whoever calls on it then has nothing under way, or waits on the Keychain.
 */
export function noting(client: Client) {
  const calls: Array<[string, unknown]> = []
  const answered: Promise<unknown>[] = []
  // What the core refuses is for whoever called to hear: here a refusal ends the wait like an answer.
  const note = <Answer>(answer: Promise<Answer>): Promise<Answer> => {
    answered.push(answer.catch(() => {}))
    return answer
  }
  const noted: Client = {
    ...client,
    call(method, params, options) {
      calls.push([method, params])
      return note(client.call(method, params, options))
    },
    subscribe(topics) {
      calls.push(["events.subscribe", { topics }])
      return note(client.subscribe(topics))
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
export async function withAccount() {
  const tracker = new ScriptedSource()
  const testCore = await ownTestCore({ devMethods: true, connectors: tracker.registry })
  const { accountId } = await testCore.client.call("sources.connect", { source: "fixture" })
  return { ...testCore, tracker, accountId, name: sourceSecretName(accountId, "token") }
}

/** Resolves with the core's accounts once `wanted` holds of them: asked now, and again at each change the core tells. */
export function listed(client: Client, wanted: (accounts: Account[]) => boolean): Promise<Account[]> {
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
