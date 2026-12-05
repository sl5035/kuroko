import fs from "node:fs"
import { SECRET_NAMES, type SecretName } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import { errorLabel, type Logger } from "../services/logger"
import type { KeychainBox } from "./secretBox"

/** What the file holds: each key that was saved, sealed, under its name. */
type SealedKeys = Partial<Record<SecretName, string>>

const SCOPE = "vault"
/** What the log says of a file that is JSON and no vault: one with a name the protocol lacks, or a value that is no text. */
const NOT_A_VAULT = "not_a_vault"

/** The sealed keys a file's JSON holds, or null when it holds anything else. */
function sealedKeys(parsed: unknown): SealedKeys | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const entries: Array<[string, unknown]> = Object.entries(parsed)
  const sealed: SealedKeys = {}
  for (const [name, value] of entries) {
    const known = SECRET_NAMES.find((secretName) => secretName === name)
    if (known === undefined || typeof value !== "string" || value === "") return null
    sealed[known] = value
  }
  return sealed
}

/** A key could not be saved or removed. The message is for the user: what happened, and what to do next. */
export class VaultError extends Error {
  override name = "VaultError"
}

export interface VaultDeps {
  /** Seals a key with the Keychain and opens it again. */
  box: KeychainBox
  logger: Pick<Logger, "warn">
}

/**
 * The keys the user saved: one file of the data folder, each key in it sealed with the Keychain under its name. It
 * fails closed: a key that cannot be sealed is not saved, and one that cannot be opened is as good as not set.
 */
export class Vault {
  private readonly listeners: Array<(name: SecretName) => void> = []

  constructor(
    private readonly file: string,
    private readonly deps: VaultDeps
  ) {}

  /** Seals a key and saves it under a name. Throws VaultError, with nothing written, when it cannot be sealed or saved. */
  set(name: SecretName, value: string): void {
    let sealed: string
    try {
      sealed = this.deps.box.encrypt(value)
    } catch (err) {
      this.deps.logger.warn(SCOPE, "key not sealed", { name, error: errorLabel(err) })
      throw new VaultError(
        t(
          "The key was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then save the key again."
        ),
        { cause: err }
      )
    }
    this.write({ ...this.read(), [name]: sealed }, (code) =>
      t("The key was not saved: Kuroko could not write to its data folder ({code}). Check that you can write there, then save it again.", {
        code
      })
    )
    this.changed(name)
  }

  /** Removes the key saved under a name, if one is. Throws VaultError when the file cannot be written. */
  remove(name: SecretName): void {
    const { [name]: _removed, ...kept } = this.read()
    this.write(kept, (code) =>
      t(
        "The key was not removed: Kuroko could not write to its data folder ({code}). Check that you can write there, then remove it again.",
        {
          code
        }
      )
    )
    this.changed(name)
  }

  /** The names a key is saved under that opens, in the protocol's order: what the core holds once it was handed them. */
  names(): SecretName[] {
    const sealed = this.read()
    return SECRET_NAMES.filter((name) => this.opened(name, sealed[name]) !== null)
  }

  /** The key saved under a name, or null when none is, and when it cannot be opened: that is reported, by its name alone. */
  open(name: SecretName): string | null {
    return this.opened(name, this.read()[name])
  }

  /** Hears of each key that was saved or removed, once the file holds the change. */
  onChange(listener: (name: SecretName) => void): void {
    this.listeners.push(listener)
  }

  private changed(name: SecretName): void {
    for (const listener of this.listeners) listener(name)
  }

  private opened(name: SecretName, sealed: string | undefined): string | null {
    if (sealed === undefined) return null
    try {
      return this.deps.box.decrypt(sealed)
    } catch {
      // Why it would not open is the box's to say to a user. The log gets which key it was, and nothing of the key.
      this.deps.logger.warn(SCOPE, "key not opened", { name })
      return null
    }
  }

  /** What the file holds. No file is a vault with no key in it; one that cannot be read is reported and holds none either. */
  private read(): SealedKeys {
    let sealed: SealedKeys | null
    try {
      sealed = sealedKeys(JSON.parse(fs.readFileSync(this.file, "utf8")))
    } catch (err) {
      if (errorLabel(err) !== "ENOENT") this.deps.logger.warn(SCOPE, "file not read", { error: errorLabel(err) })
      return {}
    }
    if (sealed === null) this.deps.logger.warn(SCOPE, "file not read", { error: NOT_A_VAULT })
    return sealed ?? {}
  }

  /**
   * Replaces the file with one that holds these keys: written beside it and renamed, so the file is whole at every
   * moment. Throws VaultError when it cannot, with the words `failed` has for the code of what went wrong.
   */
  private write(sealed: SealedKeys, failed: (code: string) => string): void {
    const beside = `${this.file}.tmp`
    try {
      fs.writeFileSync(beside, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 })
      // A file takes that mode only when it is made: one a cut-short write left behind keeps the mode it had.
      fs.chmodSync(beside, 0o600)
      fs.renameSync(beside, this.file)
    } catch (err) {
      throw new VaultError(failed(errorLabel(err)), { cause: err })
    }
  }
}
