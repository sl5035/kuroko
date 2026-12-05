import fs from "node:fs"
import path from "node:path"
import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"
import { describe, expect, it, vi } from "vitest"
import { keychainBox, type KeychainStorage } from "../src/main/vault/secretBox"
import { Vault, VaultError } from "../src/main/vault/vault"
import { ownTempHome } from "./ownTestCore"

const OPENAI_KEY = "sk-made-up-openai-key-for-the-vault"
const DEEPGRAM_KEY = "made-up-deepgram-key-for-the-vault"

/** Stands in for Electron's safeStorage: what it seals holds no stretch of the key, and only it opens that again. */
function standInStorage(overrides: Partial<KeychainStorage> = {}): KeychainStorage {
  const flipped = (bytes: Uint8Array): Buffer => Buffer.from(bytes.map((byte) => byte ^ 0x5a))
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => flipped(Buffer.from(value)),
    decryptString: (sealed) => flipped(sealed).toString(),
    ...overrides
  }
}

/** A vault on a file of the test's own, with what it reported and each name it told its listeners of. */
function vaultOn(storage: KeychainStorage = standInStorage(), file = path.join(ownTempHome().home, "vault.json")) {
  const warn = vi.fn((_scope: string, _message: string, _data?: unknown) => {})
  const vault = new Vault(file, { box: keychainBox(storage), logger: { warn } })
  const told: SecretName[] = []
  vault.onChange((name) => told.push(name))
  return { vault, file, warn, told }
}

/** The names the file holds a value under, as they are written in it. */
function namesIn(file: string): string[] {
  return Object.keys(JSON.parse(fs.readFileSync(file, "utf8")) as object)
}

describe("the vault", () => {
  it("holds no key before one is saved, and makes no file to say so", () => {
    const { vault, file, warn } = vaultOn()

    expect(vault.names()).toEqual([])
    expect(SECRET_NAMES.map((name) => vault.open(name))).toEqual([null, null, null, null])
    expect(fs.existsSync(file)).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it("saves a key sealed under its name, and opens it again", () => {
    const { vault, file, warn } = vaultOn()

    vault.set("openai.apiKey", OPENAI_KEY)

    expect(vault.names()).toEqual(["openai.apiKey"])
    expect(vault.open("openai.apiKey")).toBe(OPENAI_KEY)
    expect(vault.open("deepgram.apiKey")).toBeNull()
    expect(namesIn(file)).toEqual(["openai.apiKey"])
    expect(fs.readFileSync(file, "utf8")).not.toContain(OPENAI_KEY)
    expect(warn).not.toHaveBeenCalled()
  })

  it("is read from its file by the next vault on it, which is how a key outlasts the app", () => {
    const { vault, file } = vaultOn()
    vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    expect(vaultOn(standInStorage(), file).vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })

  it("keeps its file to the user alone, also where a write that was cut short left a file anyone could read", () => {
    const { vault, file } = vaultOn()
    fs.writeFileSync(`${file}.tmp`, "left behind", { mode: 0o644 })
    fs.chmodSync(`${file}.tmp`, 0o644)

    vault.set("openai.apiKey", OPENAI_KEY)

    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
    vault.remove("openai.apiKey")
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it("says the names in the protocol's order, whatever order the keys were saved in", () => {
    const { vault } = vaultOn()

    for (const name of [...SECRET_NAMES].reverse()) vault.set(name, `made-up-key-of-${name}`)

    expect(vault.names()).toEqual(SECRET_NAMES)
  })

  it("replaces the key saved under a name, and leaves every other key as it was", () => {
    const { vault } = vaultOn()
    vault.set("openai.apiKey", OPENAI_KEY)
    vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    vault.set("openai.apiKey", "sk-another-made-up-key")

    expect(vault.open("openai.apiKey")).toBe("sk-another-made-up-key")
    expect(vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })

  it("removes the key saved under a name, and leaves every other key as it was", () => {
    const { vault, file } = vaultOn()
    vault.set("openai.apiKey", OPENAI_KEY)
    vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    vault.remove("openai.apiKey")

    expect(vault.names()).toEqual(["deepgram.apiKey"])
    expect(vault.open("openai.apiKey")).toBeNull()
    expect(vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(namesIn(file)).toEqual(["deepgram.apiKey"])
  })

  it("tells its listeners of each key saved or removed, once the file holds the change", () => {
    const { vault, told } = vaultOn()
    const heldWhenTold: SecretName[][] = []
    vault.onChange(() => heldWhenTold.push(vault.names()))

    vault.set("openai.apiKey", OPENAI_KEY)
    vault.remove("openai.apiKey")
    // Nothing was saved under this name. Whoever follows the vault is told all the same, and can pass on that none is.
    vault.remove("anthropic.apiKey")

    expect(told).toEqual(["openai.apiKey", "openai.apiKey", "anthropic.apiKey"])
    expect(heldWhenTold).toEqual([["openai.apiKey"], [], []])
  })
})

describe("a vault whose Keychain cannot seal", () => {
  const CANNOT_SEAL: Array<[string, Partial<KeychainStorage>]> = [
    ["says that it is unavailable", { isEncryptionAvailable: () => false }],
    [
      "fails as a key is sealed",
      {
        encryptString() {
          throw new Error("made-up failure of the Keychain")
        }
      }
    ]
  ]

  it.each(CANNOT_SEAL)("saves nothing when the Keychain %s, and says so in words for the user", (_how, broken) => {
    const { vault, file, warn, told } = vaultOn(standInStorage(broken))

    let failure: unknown
    try {
      vault.set("openai.apiKey", OPENAI_KEY)
    } catch (err) {
      failure = err
    }

    expect(failure).toBeInstanceOf(VaultError)
    expect((failure as VaultError).message).toMatch(/^The key was not saved: .*Keychain.* save the key again\.$/)
    // Nothing in the clear, and nothing at all: neither the file nor the one written beside it.
    expect(fs.readdirSync(path.dirname(file)).filter((entry) => entry.startsWith(path.basename(file)))).toEqual([])
    expect(vault.names()).toEqual([])
    expect(told).toEqual([])
    expect(warn).toHaveBeenCalledWith("vault", "key not sealed", { name: "openai.apiKey", error: "Error" })
    expect(JSON.stringify([(failure as VaultError).message, warn.mock.calls])).not.toContain(OPENAI_KEY)
  })

  it("keeps the key that was saved under the name before", () => {
    const storage = standInStorage()
    const { vault } = vaultOn(storage)
    vault.set("openai.apiKey", OPENAI_KEY)
    storage.isEncryptionAvailable = () => false

    expect(() => vault.set("openai.apiKey", "sk-another-made-up-key")).toThrow(VaultError)

    storage.isEncryptionAvailable = () => true
    expect(vault.open("openai.apiKey")).toBe(OPENAI_KEY)
  })
})

describe("a key the vault cannot open", () => {
  const CANNOT_OPEN: Array<[string, Partial<KeychainStorage>]> = [
    ["the Keychain is unavailable", { isEncryptionAvailable: () => false }],
    [
      "the Keychain no longer has what sealed it",
      {
        decryptString() {
          throw new Error("made-up failure of the Keychain")
        }
      }
    ]
  ]

  it.each(CANNOT_OPEN)("is as good as not set when %s, and is reported by its name alone", (_why, broken) => {
    const { vault, file } = vaultOn()
    vault.set("openai.apiKey", OPENAI_KEY)
    const later = vaultOn(standInStorage(broken), file)

    expect(later.vault.open("openai.apiKey")).toBeNull()
    expect(later.warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
    // The core is handed no such key, so it is not among the names that are set either.
    expect(later.vault.names()).toEqual([])
  })

  it("leaves the keys beside it as they are: each opens, and is named as set", () => {
    const storage = standInStorage()
    const { vault, file, warn } = vaultOn(storage)
    vault.set("deepgram.apiKey", DEEPGRAM_KEY)
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), "openai.apiKey": "enc:bm8gc3VjaCBzZWFs" }))
    storage.decryptString = (sealed) => {
      if (sealed.toString() === "no such seal") throw new Error("made-up failure of the Keychain")
      return standInStorage().decryptString(sealed)
    }

    expect(vault.names()).toEqual(["deepgram.apiKey"])
    expect(vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
    expect(warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
  })

  it("is one the file holds under the name but that no vault sealed", () => {
    const { vault, file, warn } = vaultOn()
    fs.writeFileSync(file, JSON.stringify({ "openai.apiKey": OPENAI_KEY }))

    expect(vault.open("openai.apiKey")).toBeNull()
    expect(warn.mock.calls).toEqual([["vault", "key not opened", { name: "openai.apiKey" }]])
    expect(vault.names()).toEqual([])
  })
})

describe("a vault file that cannot be read", () => {
  const UNREADABLE: Array<[string, string, string]> = [
    ["is not JSON", `{"openai.apiKey": "enc:${OPENAI_KEY}`, "SyntaxError"],
    ["holds a name the protocol lacks", JSON.stringify({ "openai.apiKey": "enc:YQ==", "other.apiKey": "enc:YQ==" }), "not_a_vault"],
    ["holds something that is no sealed key", JSON.stringify({ "openai.apiKey": 7 }), "not_a_vault"],
    ["holds a list", JSON.stringify(["enc:YQ=="]), "not_a_vault"]
  ]

  it.each(UNREADABLE)("holds no key when it %s, and is reported without a word of what it holds", (_how, text, error) => {
    const { vault, file, warn } = vaultOn()
    fs.writeFileSync(file, text)

    expect(vault.names()).toEqual([])
    expect(vault.open("openai.apiKey")).toBeNull()

    expect(warn.mock.calls).toEqual([
      ["vault", "file not read", { error }],
      ["vault", "file not read", { error }]
    ])
  })

  it("holds no key when it is no file at all", () => {
    const { vault, file, warn } = vaultOn()
    fs.mkdirSync(file)

    expect(vault.names()).toEqual([])
    expect(warn.mock.calls).toEqual([["vault", "file not read", { error: "EISDIR" }]])
  })

  it("is replaced by the next key that is saved", () => {
    const { vault, file } = vaultOn()
    fs.writeFileSync(file, "not a vault")

    vault.set("deepgram.apiKey", DEEPGRAM_KEY)

    expect(vault.names()).toEqual(["deepgram.apiKey"])
    expect(vault.open("deepgram.apiKey")).toBe(DEEPGRAM_KEY)
  })
})

describe("a vault file that cannot be written", () => {
  /** A vault whose file would lie in a folder that does not exist. */
  function unwritable() {
    return vaultOn(standInStorage(), path.join(ownTempHome().home, "no-such-folder", "vault.json"))
  }

  it("fails the save in words for the user that name what went wrong, and tells nobody of a key", () => {
    const { vault, told } = unwritable()

    expect(() => vault.set("openai.apiKey", OPENAI_KEY)).toThrow(VaultError)
    expect(() => vault.set("openai.apiKey", OPENAI_KEY)).toThrow(/^The key was not saved: .*data folder \(ENOENT\)\. .* save it again\.$/)

    expect(told).toEqual([])
  })

  it("fails the removal likewise", () => {
    const { vault, told } = unwritable()

    expect(() => vault.remove("openai.apiKey")).toThrow(VaultError)
    expect(() => vault.remove("openai.apiKey")).toThrow(/^The key was not removed: .*data folder \(ENOENT\)\. .* remove it again\.$/)

    expect(told).toEqual([])
  })
})
