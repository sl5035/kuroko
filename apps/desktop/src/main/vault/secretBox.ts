/** Electron's safeStorage, as much of it as the box uses: the calls that do not hold the shell while the Keychain answers. */
export interface KeychainStorage {
  isAsyncEncryptionAvailable(): Promise<boolean>
  encryptStringAsync(plainText: string): Promise<Buffer>
  decryptStringAsync(encrypted: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
}

/** A key that was opened, and whether the Keychain asks for it to be sealed again: its own key has changed since. */
export interface Opened {
  plain: string
  reseal: boolean
}

/** Seals a key into text that can be saved, and opens it again. Both reject when they cannot. */
export interface KeychainBox {
  encrypt(plain: string): Promise<string>
  decrypt(stored: string): Promise<Opened>
}

/** Seals keys with the OS keychain, and refuses to save or read one when it is unavailable. */
export function keychainBox(storage: KeychainStorage): KeychainBox {
  const requireKeychain = async () => {
    if (!(await storage.isAsyncEncryptionAvailable())) {
      throw new Error("the Keychain is unavailable: nothing can be sealed or opened with it")
    }
  }
  // The vault has the words for the user: these two are for whoever reads an error's cause.
  const unreadable = () => new Error("the saved value is not one this Keychain sealed, or it no longer opens")
  return {
    async encrypt(plain) {
      await requireKeychain()
      return `enc:${(await storage.encryptStringAsync(plain)).toString("base64")}`
    },
    async decrypt(stored) {
      await requireKeychain()
      // Only what this box sealed is a key: any other saved text is refused, never sent as one.
      if (!stored.startsWith("enc:")) throw unreadable()
      try {
        const { result, shouldReEncrypt } = await storage.decryptStringAsync(Buffer.from(stored.slice(4), "base64"))
        return { plain: result, reseal: shouldReEncrypt }
      } catch {
        throw unreadable()
      }
    }
  }
}
