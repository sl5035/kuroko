import { execFileSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { keychainBox, type KeychainStorage } from "../src/main/vault/secretBox"
import { Vault, VaultError, type VaultChange } from "../src/main/vault/vault"
import { ownTempHome } from "./ownTestCore"

const OPENAI_KEY = "sk-made-up-openai-key-for-the-vault"
const DEEPGRAM_KEY = "made-up-deepgram-key-for-the-vault"
const SOURCE_SECRET = "source.01JABCDEFGHJKMNPQRSTVWXYZ0.token"
const SOURCE_TOKEN = "made-up-token-of-a-source-for-the-vault"
/** A name of the form a source's secret has, under a slot no source of this build has. */
const LATER_SLOT = "source.01JABCDEFGHJKMNPQRSTVWXYZ0.newSlot"
/** Files that are there and are no vault: how each is none, its text, and what the log says of it. */
const UNREADABLE: Array<[string, string, string]> = [
  ["is not JSON", `{"openai.apiKey": "enc:${OPENAI_KEY}`, "SyntaxError"],
  ["holds something that is no sealed key", JSON.stringify({ "openai.apiKey": 7 }), "not_a_vault"],
  ["holds an empty text", JSON.stringify({ "openai.apiKey": "" }), "not_a_vault"],
  ["holds a list", JSON.stringify(["enc:YQ=="]), "not_a_vault"],
  ["holds a bare number", "7", "not_a_vault"],
  ["holds a bare text", JSON.stringify("enc:YQ=="), "not_a_vault"],
  ["holds true", "true", "not_a_vault"],
  ["holds null", "null", "not_a_vault"]
]

/** Stands in for Electron's safeStorage: what it seals holds no stretch of the key, and only it opens that again. */
function standInStorage(overrides: Partial<KeychainStorage> = {}): KeychainStorage {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  return {
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    encryptStringAsync: (value) => Promise.resolve(flipped(Buffer.from(value))),
    decryptStringAsync: (sealed) => Promise.resolve({ result: flipped(sealed).toString(), shouldReEncrypt: false }),
    ...overrides
  }
}

/**
 * A Keychain whose own key changes when the test says so: what it sealed before opens with `shouldReEncrypt: true`
 * from then on. `holdSealOf(text)` makes the next seal of that text wait for `release()`, and resolves once it was asked for.
 */
function changingKeychain() {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  let generation = "a"
  let held: { text: string; asked(): void; gate: Promise<void> } | null = null
  let release = (): void => {}
  const keychain = {
    seals: 0,
    fails: false,
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    async encryptStringAsync(text: string): Promise<Buffer> {
      keychain.seals += 1
      if (held?.text === text) {
        const { asked, gate } = held
        held = null
        asked()
        await gate
      }
      if (keychain.fails) throw new Error("made-up failure of the Keychain")
      return Buffer.concat([Buffer.from(generation), flipped(Buffer.from(text))])
    },
    decryptStringAsync(sealed: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }> {
      return Promise.resolve({
        result: flipped(sealed.subarray(1)).toString(),
        shouldReEncrypt: sealed.subarray(0, 1).toString() !== generation
      })
    },
    changeOwnKey(): void {
      generation = "b"
    },
    holdSealOf(text: string): Promise<void> {
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return new Promise((resolve) => {
        held = { text, asked: resolve, gate }
      })
    },
    release: (): void => release()
  }
  return keychain
}

/** A vault on a file of the test's own, with what it reported and each change it told its listeners of. */
function vaultOn(storage: KeychainStorage = standInStorage(), file = path.join(ownTempHome().home, "vault.json")) {
  const warn = vi.fn((_scope: string, _message: string, _data?: unknown) => {})
  const vault = new Vault(file, { box: keychainBox(storage), logger: { warn } })
  const told: VaultChange[] = []
  vault.onChange((change) => told.push(change))
  return { vault, file, warn, told }
}

/** The names the file holds a value under, as they are written in it. */
function namesIn(file: string): string[] {
  return Object.keys(JSON.parse(fs.readFileSync(file, "utf8")) as object)
}

/** The sealed text the file holds under a name, as it is written in it. */
function sealedIn(file: string, name: string): string | undefined {
  return (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string | undefined>)[name]
}

/** A file's text as the vault writes it, for these entries in this order. */
function textOf(entries: Array<[string, string]>): string {
  // Made in one step: written as an object literal, the member named __proto__ would be missing from the text.
  return `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`
}

/** What a change rejects with, or undefined when it is made. */
function failureOf(change: Promise<void>): Promise<unknown> {
  return change.then(
    () => undefined,
    (err: unknown) => err
  )
}

describe("the vault", () => {
  it("holds no key before one is saved, and makes no file to say so", async () => {
    const { vault, file, warn } = vaultOn()

    expect(await vault.names()).toEqual([])
    expect(await Promise.all(SECRET_NAMES.map((name) => vault.open(name)))).toEqual([null, null, null, null])
    expect(fs.existsSync(file)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it("saves a key sealed under its name, and opens it again", async () => {
    const { vault, file, warn } = vaultOn()

    await vault.set("openai.apiKey", OPENAI_KEY)

    expect(await vault.names()).toEqual(["openai.apiKey"])
    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(await vault.open("deepgram.apiKey")).toBeNull()
    expect(namesIn(file)).toEqual(["openai.apiKey"])
    expect(fs.readFileSync(file, "utf8")).not.toContain(OPENAI_KEY)
    expect(warn).not.toHaveBeenCalled()
  })

  it("is read from its file by the next vault on it, which is how a key outlasts the app", async () => {
    const { vault, file } = vaultOn()
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    expect(await vaultOn(standInStorage(), file).vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })

  it("keeps its file to the user alone, also where a write that was cut short left a file anyone could read", async () => {
    const { vault, file } = vaultOn()
    fs.writeFileSync(`${file}.tmp`, "left behind", { mode: 0o644 })
    fs.chmodSync(`${file}.tmp`, 0o644)

    await vault.set("openai.apiKey", OPENAI_KEY)

    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    vault.remove("openai.apiKey")
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("says the names in the protocol's order, whatever order the keys were saved in", async () => {
    const { vault } = vaultOn()

    for (const name of [...SECRET_NAMES].reverse()) await vault.set(name, `made-up-key-of-${name}`)

    expect(await vault.names()).toEqual(SECRET_NAMES)
  })

  it("replaces the key saved under a name, and leaves every other key as it was", async () => {
    const { vault } = vaultOn()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    await vault.set("openai.apiKey", "sk-another-made-up-key")

    expect(await vault.open("openai.apiKey")).toBe("sk-another-made-up-key")
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })

  it("removes the key saved under a name, and leaves every other key as it was", async () => {
    const { vault, file } = vaultOn()
    await vault.set("openai.apiKey", OPENAI_KEY)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    vault.remove("openai.apiKey")

    expect(await vault.names()).toEqual(["deepgram.apiKey"])
    expect(await vault.open("openai.apiKey")).toBeNull()
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(namesIn(file)).toEqual(["deepgram.apiKey"])
  })

  it("tells its listeners of each key saved or removed, once the file holds the change, with the key that was saved", async () => {
    const { vault, file, told } = vaultOn()
    const heldWhenTold: string[][] = []
    vault.onChange(() => heldWhenTold.push(namesIn(file)))

    await vault.set("openai.apiKey", OPENAI_KEY)
    vault.remove("openai.apiKey")
    // Nothing was saved under this name. Whoever follows the vault is told all the same, and can pass on that none is.
    vault.remove("anthropic.apiKey")

    expect(told).toEqual([
      { name: "openai.apiKey", value: OPENAI_KEY },
      { name: "openai.apiKey", value: null },
      { name: "anthropic.apiKey", value: null }
    ])
    expect(heldWhenTold).toEqual([["openai.apiKey"], [], []])
  })

  // The Keychain takes its turn before the file is read, so a save that overlaps another finds the other's key there.
  it("holds both of two keys that were saved at once", async () => {
    let sealAsked = (): void => {}
    let letSealGo = (): void => {}
    const asked = new Promise<void>((resolve) => {
      sealAsked = resolve
    })
    const held = new Promise<void>((resolve) => {
      letSealGo = resolve
    })
    const seal = standInStorage().encryptStringAsync
    // The seal of the first key waits until the test lets it go, and the test is told once it was asked for.
    const storage = standInStorage({
      async encryptStringAsync(value) {
        if (value === OPENAI_KEY) {
          sealAsked()
          await held
        }
        return seal(value)
      }
    })
    const { vault, file } = vaultOn(storage)

    const first = vault.set("openai.apiKey", OPENAI_KEY)
    await asked
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    letSealGo()
    await first

    expect(namesIn(file).sort()).toEqual(["deepgram.apiKey", "openai.apiKey"])
  })
})

// A removal is made at once and a save once the Keychain has answered, so one asked for later can be made first.
describe("a key whose name is changed again while the Keychain seals it", () => {
  /** A vault with a save of `OPENAI_KEY` under way: its seal was asked for, and the Keychain holds it until `release()`. */
  async function withSaveUnderWay() {
    const keychain = changingKeychain()
    const on = vaultOn(keychain)
    const sealing = keychain.holdSealOf(OPENAI_KEY)
    const saving = on.vault.set("openai.apiKey", OPENAI_KEY)
    await sealing
    return { keychain, ...on, saving }
  }

  it("is not saved once its name was removed, and nobody is told of it: the removal was asked for last", async () => {
    const { keychain, vault, file, told, saving } = await withSaveUnderWay()

    vault.remove("openai.apiKey")
    keychain.release()
    // To whoever asked for it the save went well: the key was removed after it, as it was asked.
    await expect(saving).resolves.toBeUndefined()

    expect(namesIn(file)).toEqual([])
    expect(await vault.open("openai.apiKey")).toBeNull()
    expect(told).toEqual([{ name: "openai.apiKey", value: null }])
  })

  it("is not saved over the key that was saved under its name after it", async () => {
    const { keychain, vault, told, saving } = await withSaveUnderWay()

    await vault.set("openai.apiKey", "sk-another-made-up-key")
    keychain.release()
    await expect(saving).resolves.toBeUndefined()

    expect(await vault.open("openai.apiKey")).toBe("sk-another-made-up-key")
    expect(told).toEqual([{ name: "openai.apiKey", value: "sk-another-made-up-key" }])
  })

  it("is saved over the key that was asked for before it, though that one reached the file meanwhile", async () => {
    const keychain = changingKeychain()
    const { vault, told } = vaultOn(keychain)
    const sealing = keychain.holdSealOf(OPENAI_KEY)
    const earlier = vault.set("openai.apiKey", "sk-another-made-up-key")
    const saving = vault.set("openai.apiKey", OPENAI_KEY)
    await sealing
    await earlier
    expect(await vault.open("openai.apiKey")).toBe("sk-another-made-up-key")

    keychain.release()
    await saving

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(told).toEqual([
      { name: "openai.apiKey", value: "sk-another-made-up-key" },
      { name: "openai.apiKey", value: OPENAI_KEY }
    ])
  })

  // Only a change that was made counts: one that failed left the file as it was, and its failure was told to whoever asked.
  it("is saved all the same when the key that was to replace it could not be sealed", async () => {
    const { keychain, vault, told, saving } = await withSaveUnderWay()

    keychain.fails = true
    await expect(vault.set("openai.apiKey", "sk-another-made-up-key")).rejects.toThrow(VaultError)
    keychain.fails = false
    keychain.release()
    await saving

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(told).toEqual([{ name: "openai.apiKey", value: OPENAI_KEY }])
  })

  it("is saved all the same when the removal of its name could not be written", async () => {
    const { keychain, vault, file, told, saving } = await withSaveUnderWay()

    // A folder lies where the vault writes beside its file, for as long as the removal is tried.
    fs.mkdirSync(`${file}.tmp`)
    expect(() => vault.remove("openai.apiKey")).toThrow(VaultError)
    fs.rmdirSync(`${file}.tmp`)
    keychain.release()
    await saving

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(told).toEqual([{ name: "openai.apiKey", value: OPENAI_KEY }])
  })

  it("is saved all the same when the key that was to replace it was sealed and could not be written", async () => {
    const { keychain, vault, file, told, saving } = await withSaveUnderWay()

    // A folder lies where the vault writes beside its file, for as long as the second save is tried.
    fs.mkdirSync(`${file}.tmp`)
    await expect(vault.set("openai.apiKey", "sk-another-made-up-key")).rejects.toThrow(
      /^The key was not saved: .*data folder \(EISDIR\)\. .* save it again\.$/
    )
    fs.rmdirSync(`${file}.tmp`)
    keychain.release()
    await saving

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(told).toEqual([{ name: "openai.apiKey", value: OPENAI_KEY }])
  })
})

describe("a vault whose Keychain cannot seal", () => {
  const CANNOT_SEAL: Array<[string, Partial<KeychainStorage>]> = [
    ["says that it is unavailable", { isAsyncEncryptionAvailable: () => Promise.resolve(false) }],
    ["fails as a key is sealed", { encryptStringAsync: () => Promise.reject(new Error("made-up failure of the Keychain")) }]
  ]

  it.each(CANNOT_SEAL)("saves nothing when the Keychain %s, and says so in words for the user", async (_how, broken) => {
    const { vault, file, warn, told } = vaultOn(standInStorage(broken))

    let failure: unknown
    try {
      await vault.set("openai.apiKey", OPENAI_KEY)
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).message).toMatch(/^The key was not saved: .*Keychain.* save the key again\.$/)
    // Nothing in the clear, and nothing at all: neither the file nor the one written beside it.
    expect(fs.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith(path.basename(file)))).toEqual([])
    expect(await vault.names()).toEqual([])
    expect(told).toEqual([])
    expect(warn).toHaveBeenCalledWith("vault", "key not sealed", { name: "openai.apiKey", error: "Error" })
    expect(JSON.stringify([(failure as VaultError).message, warn.mock.calls])).not.toContain(OPENAI_KEY)
  })

  it("keeps the key that was saved under the name before", async () => {
    const storage = standInStorage()
    const { vault } = vaultOn(storage)
    await vault.set("openai.apiKey", OPENAI_KEY)
    storage.isAsyncEncryptionAvailable = () => Promise.resolve(false)

    await expect(vault.set("openai.apiKey", "sk-another-made-up-key")).rejects.toThrow(VaultError)

    storage.isAsyncEncryptionAvailable = () => Promise.resolve(true)
    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
  })
})

describe("a key the vault cannot open", () => {
  const CANNOT_OPEN: Array<[string, Partial<KeychainStorage>]> = [
    ["the Keychain is unavailable", { isAsyncEncryptionAvailable: () => Promise.resolve(false) }],
    [
      "the Keychain no longer has what sealed it",
      { decryptStringAsync: () => Promise.reject(new Error("made-up failure of the Keychain")) }
    ]
  ]

  it.each(CANNOT_OPEN)("is as good as not set when %s, and is reported by its name alone", async (_why, broken) => {
    const { vault, file } = vaultOn()
    await vault.set("openai.apiKey", OPENAI_KEY)
    const later = vaultOn(standInStorage(broken), file)

    expect(await later.vault.open("openai.apiKey")).toBeNull()
    expect(later.warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
    // The core is handed no such key, so it is not among the names that are set either.
    expect(await later.vault.names()).toEqual([])
  })

  it("leaves the keys beside it as they are: each opens, and is named as set", async () => {
    const storage = standInStorage()
    const { vault, file, warn } = vaultOn(storage)
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), "openai.apiKey": "enc:bm8gc3VjaCBzZWFs" }))
    storage.decryptStringAsync = (sealed) => {
      if (sealed.toString() === "no such seal") return Promise.reject(new Error("made-up failure of the Keychain"))
      return standInStorage().decryptStringAsync(sealed)
    }

    expect(await vault.names()).toEqual(["deepgram.apiKey"])
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
  })

  it("is one the file holds under the name but that no vault sealed", async () => {
    const { vault, file, warn } = vaultOn()
    fs.writeFileSync(file, JSON.stringify({ "openai.apiKey": OPENAI_KEY }))

    expect(await vault.open("openai.apiKey")).toBeNull()
    expect(warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
    expect(await vault.names()).toEqual([])
  })
})

describe("a key the Keychain asks to have sealed again", () => {
  /**
   * A vault on a file whose keys the Keychain sealed before its own key changed: `openai.apiKey`, and those a test has beside it.
   * Nothing it reported or told its listeners is of those saves, which an earlier vault made. `sealed()` is what the file holds as a key.
   */
  async function withOldSeal(beside: Array<[SecretName, string]> = []) {
    const keychain = changingKeychain()
    const { vault: earlier, file } = vaultOn(keychain)
    await earlier.set("openai.apiKey", OPENAI_KEY)
    for (const [name, key] of beside) await earlier.set(name, key)
    keychain.changeOwnKey()
    return { keychain, ...vaultOn(keychain, file), sealed: (name: SecretName = "openai.apiKey") => sealedIn(file, name) }
  }

  it("is sealed again as it is opened, and the file rewritten with the new seal", async () => {
    const { keychain, vault, file, warn, told, sealed } = await withOldSeal()
    const before = sealed()
    const seals = keychain.seals

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)

    expect(sealed()).not.toBe(before)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(keychain.seals - seals).toBe(1)
    // The key is the one it was, so nobody is told of a change.
    expect(told).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it("is not sealed a second time", async () => {
    const { keychain, vault, sealed } = await withOldSeal()
    const seals = keychain.seals
    await vault.open("openai.apiKey")
    const after = sealed()

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)

    // One seal over the two openings: the first one's.
    expect(keychain.seals - seals).toBe(1)
    expect(sealed()).toBe(after)
  })

  it("leaves the keys beside it in the file as they were", async () => {
    const { vault, file, sealed } = await withOldSeal([["deepgram.apiKey", DEEPGRAM_KEY]])
    const before = sealed()
    const beside = sealed("deepgram.apiKey")

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)

    expect(sealed()).not.toBe(before)
    expect(namesIn(file).sort()).toEqual(["deepgram.apiKey", "openai.apiKey"])
    expect(sealed("deepgram.apiKey")).toBe(beside)
  })

  // A core that is ready is handed every key, so the vault opens them all at once, and each new seal is written by itself.
  it("is sealed again once, as the key beside it is, when both are opened at once, and neither new seal is lost to the other", async () => {
    const { keychain, vault, file, warn, told } = await withOldSeal([["deepgram.apiKey", DEEPGRAM_KEY]])
    const seals = keychain.seals

    expect(await vault.names()).toEqual(["openai.apiKey", "deepgram.apiKey"])

    expect(keychain.seals - seals).toBe(2)
    expect(namesIn(file).sort()).toEqual(["deepgram.apiKey", "openai.apiKey"])
    // The file holds both new seals: each key opens as the one it was, and neither is sealed again for it.
    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(keychain.seals - seals).toBe(2)
    expect(told).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it("is not written over the key that replaced it meanwhile", async () => {
    const { keychain, vault, sealed } = await withOldSeal()
    const sealing = keychain.holdSealOf(OPENAI_KEY)
    const opening = vault.open("openai.apiKey")
    await sealing

    await vault.set("openai.apiKey", "sk-another-made-up-key")
    const replaced = sealed()
    keychain.release()

    expect(await opening).toBe(OPENAI_KEY)
    expect(sealed()).toBe(replaced)
    expect(await vault.open("openai.apiKey")).toBe("sk-another-made-up-key")
  })

  it("stays removed when it was removed meanwhile", async () => {
    const { keychain, vault, file } = await withOldSeal()
    const sealing = keychain.holdSealOf(OPENAI_KEY)
    const opening = vault.open("openai.apiKey")
    await sealing

    vault.remove("openai.apiKey")
    keychain.release()

    expect(await opening).toBe(OPENAI_KEY)
    expect(namesIn(file)).toEqual([])
    expect(await vault.open("openai.apiKey")).toBeNull()
  })

  it("still opens when it cannot be sealed again, and keeps the seal it had", async () => {
    const { keychain, vault, warn, sealed } = await withOldSeal()
    const before = sealed()
    keychain.fails = true

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)

    expect(sealed()).toBe(before)
    expect(warn.mock.calls).toEqual([["vault", "key not sealed again", { name: "openai.apiKey", error: "Error" }]])
  })

  it("still opens when the file cannot be written, which is reported by the file system's code", async () => {
    const { vault, file, warn, sealed } = await withOldSeal()
    const before = sealed()
    // A folder lies where the vault writes beside its file.
    fs.mkdirSync(`${file}.tmp`)

    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)

    expect(sealed()).toBe(before)
    expect(warn.mock.calls).toEqual([["vault", "key not sealed again", { name: "openai.apiKey", error: "EISDIR" }]])
    expect(JSON.stringify(warn.mock.calls)).not.toContain(OPENAI_KEY)
  })
})

// A later build may seal under a name this one lacks, or under a slot this one's sources do not have.
describe("an entry under a name the vault cannot read", () => {
  /**
   * A vault on a file the test wrote: `OPENAI_KEY` as the Keychain seals it (`sealedKey`), among three entries under names
   * this build cannot read, each of which looks like a seal. `entries` is what the file holds, in the file's order.
   */
  async function amongSuchEntries(storage: KeychainStorage = standInStorage()) {
    const on = vaultOn(storage)
    const sealedKey = await keychainBox(storage).encrypt(OPENAI_KEY)
    const entries: Array<[string, string]> = [
      ["other.apiKey", "enc:b3RoZXI="],
      ["openai.apiKey", sealedKey],
      [LATER_SLOT, "enc:bGF0ZXI="],
      ["__proto__", "enc:cHJvdG8="]
    ]
    fs.writeFileSync(on.file, textOf(entries))
    // A test whose file lacked that member would pass against a vault that loses it.
    expect(fs.readFileSync(on.file, "utf8")).toContain('"__proto__"')
    return { ...on, entries, sealedKey }
  }

  it("does not make the file unreadable: the keys beside it open and are named, and nothing is reported", async () => {
    const { vault, warn } = await amongSuchEntries()

    expect(await vault.names()).toEqual(["openai.apiKey"])
    expect(await vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(warn).not.toHaveBeenCalled()
  })

  it("is kept as it was written through a save, a removal and a seal made again, in the file's order", async () => {
    const keychain = changingKeychain()
    const { vault, file, entries } = await amongSuchEntries(keychain)
    const [other, , later, proto] = entries
    const sealed = await keychainBox(keychain).encrypt(DEEPGRAM_KEY)

    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    expect(fs.readFileSync(file, "utf8")).toBe(textOf([...entries, ["deepgram.apiKey", sealed]]))

    vault.remove("openai.apiKey")
    expect(fs.readFileSync(file, "utf8")).toBe(textOf([other, later, proto, ["deepgram.apiKey", sealed]]))

    keychain.changeOwnKey()
    const sealedAgain = await keychainBox(keychain).encrypt(DEEPGRAM_KEY)
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(sealedAgain).not.toBe(sealed)
    expect(fs.readFileSync(file, "utf8")).toBe(textOf([other, later, proto, ["deepgram.apiKey", sealedAgain]]))
  })

  it("is never opened", async () => {
    const opened: string[] = []
    const open = standInStorage().decryptStringAsync
    const storage = standInStorage({
      decryptStringAsync(sealed) {
        opened.push(`enc:${sealed.toString("base64")}`)
        return open(sealed)
      }
    })
    const { vault, sealedKey } = await amongSuchEntries(storage)

    await vault.names()
    for (const name of SECRET_NAMES) await vault.open(name)

    // One opening for the names and one for the key by its name, both of the one key: the Keychain was handed nothing else.
    expect(opened).toEqual([sealedKey, sealedKey])
  })
})

describe("a vault file that cannot be read", () => {
  it.each(UNREADABLE)("holds no key when it %s, and is reported without a word of what it holds", async (_how, text, error) => {
    const { vault, file, warn } = vaultOn()
    fs.writeFileSync(file, text)

    expect(await vault.names()).toEqual([])
    expect(await vault.open("openai.apiKey")).toBeNull()

    expect(warn.mock.calls).toEqual([
      ["vault", "file not read", { error }],
      ["vault", "file not read", { error }]
    ])
  })

  it("holds no key when it is no file at all", async () => {
    const { vault, file, warn } = vaultOn()
    fs.mkdirSync(file)

    expect(await vault.names()).toEqual([])
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error: "EISDIR" }]])
  })

  it("is replaced by the next key that is saved", async () => {
    const { vault, file } = vaultOn()
    fs.writeFileSync(file, "not a vault")

    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    expect(await vault.names()).toEqual(["deepgram.apiKey"])
    expect(await vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })
})

describe("a vault file that cannot be written", () => {
  /** A vault whose file would lie in a folder that does not exist. */
  function unwritable() {
    return vaultOn(standInStorage(), path.join(ownTempHome().home, "no-such-folder", "vault.json"))
  }

  it("fails the save in words for the user that name what went wrong, and tells nobody of a key", async () => {
    const { vault, told } = unwritable()

    await expect(vault.set("openai.apiKey", OPENAI_KEY)).rejects.toThrow(VaultError)
    await expect(vault.set("openai.apiKey", OPENAI_KEY)).rejects.toThrow(
      /^The key was not saved: .*data folder \(ENOENT\)\. .* save it again\.$/
    )

    expect(told).toEqual([])
  })

  it("fails the removal likewise", () => {
    const { vault, told } = unwritable()

    expect(() => vault.remove("openai.apiKey")).toThrow(VaultError)
    expect(() => vault.remove("openai.apiKey")).toThrow(/^The key was not removed: .*data folder \(ENOENT\)\. .* remove it again\.$/)

    expect(told).toEqual([])
  })
})

// A save is written beside the file whole, every entry of the file with it: none of that may stay once the save has failed.
describe("what a write leaves beside the vault's file", () => {
  /** Has the folder of a vault's file take no new name and give up none, until the test has finished. */
  function lockFolderOf(file: string): void {
    const folder = path.dirname(file)
    const mode = fs.statSync(folder).mode & 0o777
    onTestFinished(() => fs.chmodSync(folder, mode))
    fs.chmodSync(folder, 0o500)
  }

  it("is removed when it cannot take the file's place", async () => {
    const { vault, file } = vaultOn()
    // A key's save is written beside a folder that lies in the file's place, and cannot be renamed over it.
    fs.mkdirSync(file)

    await expect(vault.set("openai.apiKey", OPENAI_KEY)).rejects.toThrow(/^The key was not saved: .*data folder \(EISDIR\)\. /)

    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
  })

  it.runIf(process.platform === "darwin").each([
    ["a key", "openai.apiKey", OPENAI_KEY],
    ["a source's secret", SOURCE_SECRET, SOURCE_TOKEN]
  ] as const)("is removed when the file is locked, as Finder locks one, after the save of %s", async (_what, name, value) => {
    const { vault, file } = vaultOn()
    fs.writeFileSync(file, "{}\n")
    onTestFinished(() => void execFileSync("/usr/bin/chflags", ["nouchg", file]))
    execFileSync("/usr/bin/chflags", ["uchg", file])

    await expect(vault.set(name, value)).rejects.toThrow(/data folder \(EPERM\)\. /)

    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    expect(fs.readFileSync(file, "utf8")).toBe("{}\n")
  })

  it.each([
    ["a key", "openai.apiKey", OPENAI_KEY],
    ["a source's secret", SOURCE_SECRET, SOURCE_TOKEN]
  ] as const)("holds nothing of %s whose save fails where one left there before cannot be removed", async (_what, name, value) => {
    const { vault, file } = vaultOn()
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    const before = fs.readFileSync(file, "utf8")
    fs.writeFileSync(`${file}.tmp`, "left behind")
    // What was left there can still be written to, and could not be renamed into place.
    lockFolderOf(file)

    await expect(vault.set(name, value)).rejects.toThrow(/data folder \(EACCES\)\. /)

    expect(fs.readFileSync(`${file}.tmp`, "utf8")).toBe("left behind")
    expect(fs.readFileSync(file, "utf8")).toBe(before)
  })

  it("is removed as a vault is next made on the file, and a folder in its place is left", () => {
    const left = vaultOn().file
    const folder = vaultOn().file
    fs.writeFileSync(`${left}.tmp`, textOf([[SOURCE_SECRET, "enc:bGVmdA=="]]))
    fs.mkdirSync(`${folder}.tmp`)

    const made = [vaultOn(standInStorage(), left), vaultOn(standInStorage(), folder)]

    expect(fs.existsSync(`${left}.tmp`)).toBe(false)
    expect(fs.statSync(`${folder}.tmp`).isDirectory()).toBe(true)
    expect(made.flatMap(({ warn }) => warn.mock.calls)).toEqual([])
  })

  it("is left, and reported by the file system's code, by a vault that cannot remove it as it is made", () => {
    const { file } = vaultOn()
    fs.writeFileSync(`${file}.tmp`, "left behind")
    lockFolderOf(file)

    const { warn } = vaultOn(standInStorage(), file)

    expect(fs.readFileSync(`${file}.tmp`, "utf8")).toBe("left behind")
    expect(warn.mock.calls).toEqual([["vault", "file left beside not removed", { error: "EACCES" }]])
  })
})

// The shell seals one for each slot of an account's source, under a name made of the account's id and the slot.
describe("a secret of a source's account", () => {
  it("is sealed under its name and opens again, and the file holds no stretch of it", async () => {
    const { vault, file, warn } = vaultOn()

    await vault.set(SOURCE_SECRET, SOURCE_TOKEN)

    expect(await vault.open(SOURCE_SECRET)).toBe(SOURCE_TOKEN)
    expect(namesIn(file)).toEqual([SOURCE_SECRET])
    const text = fs.readFileSync(file, "utf8")
    // Any eight characters in a row of the secret would do to find it by.
    const stretches = Array.from({ length: SOURCE_TOKEN.length - 7 }, (_unused, start) => SOURCE_TOKEN.slice(start, start + 8))
    expect(stretches.filter((stretch) => text.includes(stretch))).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it("is not among the names of the keys, which stay in the protocol's order", async () => {
    const { vault } = vaultOn()
    await vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    await vault.set(SOURCE_SECRET, SOURCE_TOKEN)
    await vault.set("openai.apiKey", OPENAI_KEY)

    expect(await vault.names()).toEqual(["openai.apiKey", "deepgram.apiKey"])
  })

  it("is told to the listeners like a key, when it is sealed and when it is removed", async () => {
    const { vault, file, told } = vaultOn()
    const heldWhenTold: string[][] = []
    vault.onChange(() => heldWhenTold.push(namesIn(file)))

    await vault.set(SOURCE_SECRET, SOURCE_TOKEN)
    vault.remove(SOURCE_SECRET)

    expect(told).toEqual([
      { name: SOURCE_SECRET, value: SOURCE_TOKEN },
      { name: SOURCE_SECRET, value: null }
    ])
    expect(heldWhenTold).toEqual([[SOURCE_SECRET], []])
  })

  // The changes of a name are made in the order they were asked for, under a source's name as under a key's.
  it("is not saved once its name was removed while the Keychain sealed it", async () => {
    const keychain = changingKeychain()
    const { vault, file, told } = vaultOn(keychain)
    const sealing = keychain.holdSealOf(SOURCE_TOKEN)
    const saving = vault.set(SOURCE_SECRET, SOURCE_TOKEN)
    await sealing

    vault.remove(SOURCE_SECRET)
    keychain.release()
    await expect(saving).resolves.toBeUndefined()

    expect(namesIn(file)).toEqual([])
    expect(await vault.open(SOURCE_SECRET)).toBeNull()
    expect(told).toEqual([{ name: SOURCE_SECRET, value: null }])
  })

  it("is not saved when the Keychain cannot seal it, in words that speak of a credential", async () => {
    const broken = { encryptStringAsync: () => Promise.reject(new Error("made-up failure of the Keychain")) }
    const { vault, file, warn, told } = vaultOn(standInStorage(broken))

    const failure = await failureOf(vault.set(SOURCE_SECRET, SOURCE_TOKEN))

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).message).toMatch(/^The credential was not saved: .*Keychain.*then try again\.$/)
    // The words go by the name: on the same vault, a key is still spoken of as a key.
    await expect(vault.set("openai.apiKey", OPENAI_KEY)).rejects.toThrow(/^The key was not saved: .*Keychain.* save the key again\.$/)
    expect(fs.existsSync(file)).toBe(false)
    expect(told).toEqual([])
    expect(warn.mock.calls).toEqual([
      ["vault", "key not sealed", { name: SOURCE_SECRET, error: "Error" }],
      ["vault", "key not sealed", { name: "openai.apiKey", error: "Error" }]
    ])
    expect(JSON.stringify([(failure as VaultError).message, warn.mock.calls])).not.toContain(SOURCE_TOKEN)
  })

  it("is not saved when the file cannot be written, in words that speak of a credential", async () => {
    const { vault, told } = vaultOn(standInStorage(), path.join(ownTempHome().home, "no-such-folder", "vault.json"))

    const failure = await failureOf(vault.set(SOURCE_SECRET, SOURCE_TOKEN))

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).message).toMatch(/^The credential was not saved: .*data folder \(ENOENT\)\. .*then try again\.$/)
    // What the file system threw lies under it, for whoever logs the failure by its code.
    expect((failure as VaultError).cause).toMatchObject({ code: "ENOENT" })
    await expect(vault.set("openai.apiKey", OPENAI_KEY)).rejects.toThrow(
      /^The key was not saved: .*data folder \(ENOENT\)\. .* save it again\.$/
    )
    expect(told).toEqual([])
  })

  // What such a file holds may be whole, as one a later build wrote: a key's save replaces it, and the shell's own never does.
  it.each(UNREADABLE)("is not saved when the file %s, which is left as it was written, and nobody is told", async (_how, text, error) => {
    const { vault, file, warn, told } = vaultOn()
    fs.writeFileSync(file, text)

    const failure = await failureOf(vault.set(SOURCE_SECRET, SOURCE_TOKEN))

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).message).toMatch(/^The credential was not saved: Kuroko cannot read vault\.json .*then try again\.$/)
    // No call failed: the vault itself refused, so nothing lies under the refusal.
    expect((failure as VaultError).cause).toBeUndefined()
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(told).toEqual([])
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error }]])
  })

  it("is not removed from a file that cannot be read, which is left as it was written", () => {
    const { vault, file, told } = vaultOn()
    fs.writeFileSync(file, "not a vault")

    expect(() => vault.remove(SOURCE_SECRET)).toThrow(VaultError)

    expect(fs.readFileSync(file, "utf8")).toBe("not a vault")
    expect(told).toEqual([])
  })
})

// What the shell drops once the core has removed an account: no build needs what is left of it, under whatever slot.
describe("the entries of a source's account, removed together", () => {
  const ACCOUNT = "01JABCDEFGHJKMNPQRSTVWXYZ0"
  const OTHER_SECRET = "source.01JABCDEFGHJKMNPQRSTVWXYZ1.token"
  /** A name that begins with the account's id and is no entry of the account's. */
  const LONGER_ID = "source.01JABCDEFGHJKMNPQRSTVWXYZ0Z.token"
  const NEW_TOKEN = "made-up-new-token-of-a-source-for-the-vault"

  /** What a removal throws, or undefined when it is made. */
  function thrownBy(removal: () => unknown): unknown {
    try {
      removal()
    } catch (err) {
      return err
    }
    return undefined
  }

  it("are every entry under its names, a later build's slot among them, removed in one write, and every other entry is kept as it was written, in the file's order", () => {
    const { vault, file, told } = vaultOn()
    const kept: Array<[string, string]> = [
      ["openai.apiKey", "enc:a2V5"],
      [OTHER_SECRET, "enc:b3RoZXI="],
      [LONGER_ID, "enc:bG9uZ2Vy"],
      ["__proto__", "enc:cHJvdG8="]
    ]
    const [key, other, longer, proto] = kept
    fs.writeFileSync(file, textOf([key, [SOURCE_SECRET, "enc:b3du"], other, [LATER_SLOT, "enc:bGF0ZXI="], longer, proto]))
    const heldWhenTold: string[][] = []
    vault.onChange(() => heldWhenTold.push(namesIn(file)))

    expect(vault.removeAccount(ACCOUNT)).toEqual([SOURCE_SECRET, LATER_SLOT])

    expect(fs.readFileSync(file, "utf8")).toBe(textOf(kept))
    // Told of the one name this build can read, once the file holds none of the account's.
    expect(told).toEqual([{ name: SOURCE_SECRET, value: null }])
    expect(heldWhenTold).toEqual([kept.map(([name]) => name)])
  })

  it("are none where there is no file, which is not made, nor where the file holds none, which is not written", () => {
    const { vault, file, told } = vaultOn()

    expect(vault.removeAccount(ACCOUNT)).toEqual([])
    expect(fs.existsSync(file)).toBe(false)

    const text = textOf([[OTHER_SECRET, "enc:b3RoZXI="]])
    fs.writeFileSync(file, text)
    // A folder where the vault writes beside its file: a write would fail.
    fs.mkdirSync(`${file}.tmp`)
    expect(vault.removeAccount(ACCOUNT)).toEqual([])
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(told).toEqual([])
  })

  // What such a file holds may be whole, as one a later build wrote: the shell's own removal leaves it as a seal does.
  it.each(UNREADABLE)("are left in a file that %s, which is left as it was written, and nobody is told", (_how, text, error) => {
    const { vault, file, warn, told } = vaultOn()
    fs.writeFileSync(file, text)

    expect(vault.removeAccount(ACCOUNT)).toBeNull()

    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(told).toEqual([])
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error }]])
  })

  it("are kept when the file cannot be written, with what the file system threw under the VaultError, and nobody is told", () => {
    const { vault, file, told } = vaultOn()
    const text = textOf([
      [SOURCE_SECRET, "enc:b3du"],
      [LATER_SLOT, "enc:bGF0ZXI="]
    ])
    fs.writeFileSync(file, text)
    fs.mkdirSync(`${file}.tmp`)

    const failure = thrownBy(() => vault.removeAccount(ACCOUNT))

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).cause).toMatchObject({ code: "EISDIR" })
    expect(fs.readFileSync(file, "utf8")).toBe(text)
    expect(told).toEqual([])
  })

  // The changes of a name are made in the order they were asked for, also where one change is made to several names.
  it("are not saved again by a seal that was asked for before their removal and ends after it", async () => {
    const keychain = changingKeychain()
    const { vault, file, told } = vaultOn(keychain)
    await vault.set(SOURCE_SECRET, SOURCE_TOKEN)
    const sealing = keychain.holdSealOf(NEW_TOKEN)
    const saving = vault.set(SOURCE_SECRET, NEW_TOKEN)
    await sealing

    expect(vault.removeAccount(ACCOUNT)).toEqual([SOURCE_SECRET])
    keychain.release()
    await expect(saving).resolves.toBeUndefined()

    expect(namesIn(file)).toEqual([])
    expect(told).toEqual([
      { name: SOURCE_SECRET, value: SOURCE_TOKEN },
      { name: SOURCE_SECRET, value: null }
    ])
  })
})

// What the shell holds the core's accounts against: an entry counts whether or not it opens, and whatever its name.
describe("the names a vault's file holds", () => {
  it("are every name in the file's order, a key's, a source's and one this build cannot read", () => {
    // A Keychain that opens nothing: the names are the file's own, whatever would open.
    const { vault, file, warn } = vaultOn(standInStorage({ isAsyncEncryptionAvailable: () => Promise.resolve(false) }))
    const names = ["deepgram.apiKey", LATER_SLOT, SOURCE_SECRET, "__proto__", "openai.apiKey"]
    fs.writeFileSync(file, textOf(names.map((name): [string, string] => [name, "enc:YQ=="])))
    expect(fs.readFileSync(file, "utf8")).toContain('"__proto__"')

    expect(vault.held()).toEqual(names)
    expect(warn).not.toHaveBeenCalled()
  })

  it("are none where there is no file", () => {
    const { vault, file, warn } = vaultOn()

    expect(vault.held()).toEqual([])
    expect(fs.existsSync(file)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(UNREADABLE)("are not known when the file %s", (_how, text, error) => {
    const { vault, file, warn } = vaultOn()
    fs.writeFileSync(file, text)

    expect(vault.held()).toBeNull()
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error }]])
  })

  it("are not known when a folder lies in the file's place", () => {
    const { vault, file, warn } = vaultOn()
    fs.mkdirSync(file)

    expect(vault.held()).toBeNull()
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error: "EISDIR" }]])
  })
})
