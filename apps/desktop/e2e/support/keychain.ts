import crypto from "node:crypto"

/** What begins every seal: the version of the scheme. */
const VERSION = "v10"
/** The initialization vector Chromium seals with under this scheme: sixteen spaces. */
const SPACES = Buffer.alloc(16, " ")

/** The key Chromium seals with in place of the Keychain's own when it runs on its stand-in: derived from a fixed password. */
function standInKey(): Buffer {
  return crypto.pbkdf2Sync("mock_password", "saltysalt", 1003, 16, "sha1")
}

/**
 * Opens what Chromium sealed with its stand-in for the Keychain's key, the way Chromium does: the key is derived from a
 * fixed password, and the seal begins with the version of the scheme. A seal made with any other key does not open.
 */
export function openedWithStandInKey(sealed: Buffer): string {
  const opening = crypto.createDecipheriv("aes-128-cbc", standInKey(), SPACES)
  return Buffer.concat([opening.update(sealed.subarray(VERSION.length)), opening.final()]).toString()
}

/** Seals a text as Chromium does with its stand-in for the Keychain's key: what `openedWithStandInKey` opens. */
export function sealedWithStandInKey(text: string): Buffer {
  const sealing = crypto.createCipheriv("aes-128-cbc", standInKey(), SPACES)
  return Buffer.concat([Buffer.from(VERSION), sealing.update(text), sealing.final()])
}
