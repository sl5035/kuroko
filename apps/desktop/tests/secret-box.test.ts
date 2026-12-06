import { describe, expect, it, vi } from "vitest"
import { keychainBox, type KeychainStorage } from "../src/main/vault/secretBox"

function storage(overrides: Partial<KeychainStorage> = {}): KeychainStorage {
  return {
    isAsyncEncryptionAvailable: () => Promise.resolve(true),
    encryptStringAsync: (value) => Promise.resolve(Buffer.from(`sealed:${value}`)),
    decryptStringAsync: (value) => Promise.resolve({ result: value.toString().replace(/^sealed:/, ""), shouldReEncrypt: false }),
    ...overrides
  }
}
describe("the box that seals a key with the Keychain", () => {
  it("round-trips the existing enc format", async () => {
    const box = keychainBox(storage())
    const encrypted = await box.encrypt("fixture-key")
    // The mark, then what the Keychain made of the key in base64: the text a vault's file has held from the first.
    expect(encrypted).toBe("enc:c2VhbGVkOmZpeHR1cmUta2V5")
    expect(await box.decrypt(encrypted)).toEqual({ plain: "fixture-key", reseal: false })
  })
  // The text above reads the same in base64 and in its URL-safe form. These bytes tell the two apart, and ask for padding.
  it("writes the Keychain's bytes in base64's own alphabet, padded", async () => {
    const box = keychainBox(storage({ encryptStringAsync: () => Promise.resolve(Buffer.from([0xfb, 0xff, 0xfe, 0x3e])) }))
    expect(await box.encrypt("fixture-key")).toBe("enc:+//+Pg==")
  })
  it("refuses unavailable storage rather than returning plaintext, and asks it for nothing else", async () => {
    const encryptStringAsync = vi.fn()
    const decryptStringAsync = vi.fn()
    const box = keychainBox(storage({ isAsyncEncryptionAvailable: () => Promise.resolve(false), encryptStringAsync, decryptStringAsync }))
    await expect(box.encrypt("fixture-key")).rejects.toThrow(/keychain/i)
    await expect(box.decrypt("old-plaintext-key")).rejects.toThrow(/keychain/i)
    await expect(box.decrypt("enc:c2VhbGVkOmZpeHR1cmUta2V5")).rejects.toThrow(/keychain/i)
    expect(encryptStringAsync).toHaveBeenCalledTimes(0)
    expect(decryptStringAsync).toHaveBeenCalledTimes(0)
  })
  it("reports a copied or damaged credential without sending an empty key", async () => {
    const box = keychainBox(storage({ decryptStringAsync: () => Promise.reject(new Error("OS denied")) }))
    await expect(box.decrypt("enc:YQ==")).rejects.toThrow(/no longer opens/)
  })
  // A key is saved only sealed, so text without the seal's mark was put in the file some other way.
  it("refuses a saved value it did not seal, rather than use it as the key", async () => {
    const decryptStringAsync = vi.fn()
    const box = keychainBox(storage({ decryptStringAsync }))
    await expect(box.decrypt("sk-typed-into-the-file")).rejects.toThrow(/not one this Keychain sealed/)
    expect(decryptStringAsync).toHaveBeenCalledTimes(0)
  })
  // The Keychain's own key has changed since the key was sealed: it still opens, and is to be sealed with the new one.
  it("says of a key it opened that the Keychain asks for it to be sealed again", async () => {
    const box = keychainBox(storage({ decryptStringAsync: () => Promise.resolve({ result: "fixture-key", shouldReEncrypt: true }) }))
    expect(await box.decrypt("enc:YQ==")).toEqual({ plain: "fixture-key", reseal: true })
  })
})
