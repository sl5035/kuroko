import { connectCore, homePaths } from "@kuroko/core/client"
import { ScriptedSource } from "@kuroko/core/testing"
import { sourceSecretName, type Client, type MethodResult } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { ownTestCore } from "./ownTestCore"

/** An account as a core lists it. */
export type Account = MethodResult<"sources.list">["accounts"][number]

/**
 * Stands in for Electron's safeStorage. `opens` is the test's to turn off, and `openings` counts the openings asked for.
 * `holdOpening(n)` makes the nth opening asked for from then on wait for `release()`, and resolves once it was asked for.
 * `holdOpeningOf(text)` does so for the opening of what was sealed from that text, however many are asked for before it.
 */
export function standInStorage() {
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

/** A second connection to a core, as the supervisor makes one when the first was lost. It is closed with the test. */
export async function connectedAgain(home: string): Promise<Client> {
  const client = await connectCore({ socketPath: homePaths(home).socket, client: "kuroko-shell-test" })
  onTestFinished(() => client.close())
  return client
}

/**
 * A connection to a core that notes each call made on it, in the order they were made, a subscription as the call it is.
 * `quiet()` resolves once every call was answered and a turn of the event loop has brought no other: whoever calls on it
 * then has nothing under way, or waits on the Keychain.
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
