export interface KeychainStorage {
  isEncryptionAvailable(): boolean
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

/** Seals a key into text that can be saved, and opens it again. Both throw when they cannot. */
export interface KeychainBox {
  encrypt(plain: string): string
  decrypt(stored: string): string
}

/** Seals keys with the OS keychain, and refuses to save or read one when it is unavailable. */
export function keychainBox(storage: KeychainStorage): KeychainBox {
  const requireKeychain = () => {
    if (!storage.isEncryptionAvailable()) throw new Error("the Keychain is unavailable: nothing can be sealed or opened with it")
  }
  // The vault has the words for the user: these two are for whoever reads an error's cause.
  const unreadable = () => new Error("the saved value is not one this Keychain sealed, or it no longer opens")
  return {
    encrypt(plain) {
      requireKeychain()
      return `enc:${storage.encryptString(plain).toString("base64")}`
    },
    decrypt(stored) {
      requireKeychain()
      // Only what this box sealed is a key: any other saved text is refused, never sent as one.
      if (!stored.startsWith("enc:")) throw unreadable()
      try {
        return storage.decryptString(Buffer.from(stored.slice(4), "base64"))
      } catch {
        throw unreadable()
      }
    }
  }
}
