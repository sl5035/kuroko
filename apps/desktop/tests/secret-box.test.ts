import { describe, expect, it, vi } from "vitest"
import { keychainBox, type KeychainStorage } from "../src/main/vault/secretBox"

function storage(overrides: Partial<KeychainStorage> = {}): KeychainStorage {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`sealed:${value}`),
    decryptString: (value) => value.toString().replace(/^sealed:/, ""),
    ...overrides
  }
}
describe("the box that seals a key with the Keychain", () => {
  it("round-trips the existing enc format", () => {
    const box = keychainBox(storage())
    const encrypted = box.encrypt("fixture-key")
    expect(encrypted).toMatch(/^enc:/)
    expect(box.decrypt(encrypted)).toBe("fixture-key")
  })
  it("refuses unavailable storage rather than returning plaintext", () => {
    const box = keychainBox(storage({ isEncryptionAvailable: () => false }))
    expect(() => box.encrypt("fixture-key")).toThrow(/keychain/i)
    expect(() => box.decrypt("old-plaintext-key")).toThrow(/keychain/i)
  })
  it("reports a copied or damaged credential without sending an empty key", () => {
    const box = keychainBox(
      storage({
        decryptString() {
          throw new Error("OS denied")
        }
      })
    )
    expect(() => box.decrypt("enc:YQ==")).toThrow(/no longer opens/)
  })
  // A key is saved only sealed, so text without the seal's mark was put in the file some other way.
  it("refuses a saved value it did not seal, rather than use it as the key", () => {
    const decryptString = vi.fn()
    const box = keychainBox(storage({ decryptString }))
    expect(() => box.decrypt("sk-typed-into-the-file")).toThrow(/not one this Keychain sealed/)
    expect(decryptString).not.toHaveBeenCalled()
  })
})
