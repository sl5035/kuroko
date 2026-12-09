import fs from "node:fs"
import { parseSourceSecretName, SECRET_NAMES, type SecretName, type SourceSecretName } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import { errorLabel, type Logger } from "../services/logger"
import type { KeychainBox } from "./secretBox"

/** A name the vault seals under: a provider's key, or a secret of an account of a source. */
export type VaultName = SecretName | SourceSecretName

/** What the file holds: each entry sealed, under its name. One whose name this build cannot read is kept as it was written. */
type SealedKeys = Record<string, string>

const SCOPE = "vault"
/** What the log says of a file that is JSON and no vault: one that is no object, or that holds a value that is no text. */
const NOT_A_VAULT = "not_a_vault"

/** The sealed entries a file's JSON holds, under whatever names, or null when it holds anything else. */
function sealedKeys(parsed: unknown): SealedKeys | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null
  const entries: Array<[string, unknown]> = Object.entries(parsed)
  const sealed = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== "")
  // Made in one step, not member by member: a member named __proto__ assigned to an object is lost.
  return sealed.length === entries.length ? Object.fromEntries(sealed) : null
}

/** Removes the file a write left beside the vault's own, if one is there: a folder in its place is none, and stays. */
function removeLeftBehind(beside: string): void {
  const found = fs.lstatSync(beside, { throwIfNoEntry: false })
  if (found !== undefined && !found.isDirectory()) fs.unlinkSync(beside)
}

/** Whether a name is a secret of a source's account's, and no provider's key's. */
export function isSourceSecret(name: string): name is SourceSecretName {
  return parseSourceSecretName(name) !== undefined
}

/** What a removal that could not be written says: a key's words, also under a source's name, which no user is shown. */
function notRemoved(code: string): string {
  return t(
    "The key was not removed: Kuroko could not write to its data folder ({code}). Check that you can write there, then remove it again.",
    { code }
  )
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

/** A key that was saved under a name, or removed from it: `value` is the key, or null once none is saved. */
export interface VaultChange {
  name: VaultName
  value: string | null
}

/**
 * The keys the user saved: one file of the data folder, each key in it sealed with the Keychain under its name. It
 * fails closed: a key that cannot be sealed is not saved, and one that cannot be opened is as good as not set.
 */
export class Vault {
  private readonly listeners: Array<(change: VaultChange) => void> = []
  // A save takes a turn of the Keychain and a removal none, so each change is numbered as it is asked for. `made` is
  // the number of the newest one the file holds under a name: a save that was asked for before it writes nothing.
  private asked = 0
  private readonly made = new Map<VaultName, number>()

  constructor(
    private readonly file: string,
    private readonly deps: VaultDeps
  ) {
    // A write and its rename are made in one turn: a file found beside this one was left by a process that stopped between them.
    try {
      removeLeftBehind(`${file}.tmp`)
    } catch (err) {
      deps.logger.warn(SCOPE, "file left beside not removed", { error: errorLabel(err) })
    }
  }

  /** Seals a key and saves it under a name. Rejects with VaultError, with nothing written, when it cannot be sealed or saved. */
  async set(name: VaultName, value: string): Promise<void> {
    this.asked += 1
    const turn = this.asked
    let sealed: string
    try {
      sealed = await this.deps.box.encrypt(value)
    } catch (err) {
      this.deps.logger.warn(SCOPE, "key not sealed", { name, error: errorLabel(err) })
      throw new VaultError(
        isSourceSecret(name)
          ? t(
              "The credential was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then try again."
            )
          : t(
              "The key was not saved: Kuroko could not seal it with the macOS Keychain. Unlock your keychain and let Kuroko use it, then save the key again."
            ),
        { cause: err }
      )
    }
    // The file already holds a change of this name that was asked for after this save, and keeps it. To whoever asked
    // for this one it went well: the key was saved first and then replaced or removed, in the order that was asked.
    if ((this.made.get(name) ?? 0) > turn) return
    // The file is read only once the key is sealed, and written in the same turn: of two saves at once neither is lost.
    this.write({ ...this.kept(name), [name]: sealed }, (code) =>
      isSourceSecret(name)
        ? t(
            "The credential was not saved: Kuroko could not write to its data folder ({code}). Check that you can write there, then try again.",
            { code }
          )
        : t(
            "The key was not saved: Kuroko could not write to its data folder ({code}). Check that you can write there, then save it again.",
            { code }
          )
    )
    this.made.set(name, turn)
    this.changed({ name, value })
  }

  /**
   * Removes the key saved under a name, if one is. Throws VaultError when the file cannot be written, and under a source's name also when
   * it cannot be read. Under a source's name its message is for no user: it speaks of a key, or of a save.
   */
  remove(name: VaultName): void {
    const { [name]: _removed, ...kept } = this.kept(name)
    this.write(kept, notRemoved)
    this.asked += 1
    this.made.set(name, this.asked)
    this.changed({ name, value: null })
  }

  /**
   * Removes in one write every entry under a source's account's names, a later build's slots among them, and answers their names.
   * Null when the file cannot be read, which is left as it is. Throws VaultError when it cannot be written, in words for no user.
   */
  removeAccount(accountId: string): string[] | null {
    const sealed = this.load()
    if (sealed === null) return null
    const ofAccount = (name: string): boolean => name.startsWith(`source.${accountId}.`)
    const removed = Object.keys(sealed).filter(ofAccount)
    if (removed.length === 0) return removed
    this.write(Object.fromEntries(Object.entries(sealed).filter(([name]) => !ofAccount(name))), notRemoved)
    this.asked += 1
    for (const name of removed.filter(isSourceSecret)) {
      this.made.set(name, this.asked)
      this.changed({ name, value: null })
    }
    return removed
  }

  /** The names a key is saved under that opens, in the protocol's order: what the core holds once it was handed them. */
  async names(): Promise<SecretName[]> {
    const sealed = this.read()
    const opened = await Promise.all(SECRET_NAMES.map((name) => this.opened(name, sealed[name])))
    return SECRET_NAMES.filter((_name, index) => opened[index] !== null)
  }

  /** The key saved under a name, or null when none is, and when it cannot be opened: that is reported, by its name alone. */
  open(name: VaultName): Promise<string | null> {
    return this.opened(name, this.read()[name])
  }

  /**
   * Every name the file holds an entry under, opened or not, and whether or not this build can read the name. Null
   * when the file cannot be read: nothing is known then of what it holds.
   */
  held(): string[] | null {
    const sealed = this.load()
    return sealed === null ? null : Object.keys(sealed)
  }

  /** Hears of each key that was saved or removed, once the file holds the change, with the key that was saved. */
  onChange(listener: (change: VaultChange) => void): void {
    this.listeners.push(listener)
  }

  private changed(change: VaultChange): void {
    for (const listener of this.listeners) listener(change)
  }

  private async opened(name: VaultName, sealed: string | undefined): Promise<string | null> {
    if (sealed === undefined) return null
    try {
      const { plain, reseal } = await this.deps.box.decrypt(sealed)
      if (reseal) await this.sealAgain(name, sealed, plain)
      return plain
    } catch {
      // Why it would not open is the box's to say to a user. The log gets which key it was, and nothing of the key.
      this.deps.logger.warn(SCOPE, "key not opened", { name })
      return null
    }
  }

  /**
   * Seals a key again, which the Keychain asks for once its own key has changed, and puts the new seal in the file unless
   * the file no longer holds the one that was opened. It never rejects: the old seal still opens, so a failure is only reported.
   */
  private async sealAgain(name: VaultName, sealed: string, plain: string): Promise<void> {
    try {
      const again = await this.deps.box.encrypt(plain)
      // Read only now, and written in the same turn: a key that was replaced or removed meanwhile stays as the user left it.
      const held = this.read()
      if (held[name] === sealed) this.replace({ ...held, [name]: again })
    } catch (err) {
      this.deps.logger.warn(SCOPE, "key not sealed again", { name, error: errorLabel(err) })
    }
  }

  /** What the file holds. No file is a vault with no key in it; one that cannot be read is reported and holds none either. */
  private read(): SealedKeys {
    return this.load() ?? {}
  }

  /**
   * What a change under a name is made to: what the file holds. A file that cannot be read is replaced by a key's change,
   * and left as it is by a change of a source's secret, which throws VaultError: what it holds may be whole.
   */
  private kept(name: VaultName): SealedKeys {
    const held = this.load()
    if (held !== null) return held
    if (!isSourceSecret(name)) return {}
    throw new VaultError(
      t(
        "The credential was not saved: Kuroko cannot read vault.json in its data folder, and left that file as it is. Make it readable, or move it away to start again with nothing saved, then try again."
      )
    )
  }

  /** What the file holds, or null for one that cannot be read, which is reported. No file is a vault with nothing in it. */
  private load(): SealedKeys | null {
    let sealed: SealedKeys | null
    try {
      sealed = sealedKeys(JSON.parse(fs.readFileSync(this.file, "utf8")))
    } catch (err) {
      if (errorLabel(err) === "ENOENT") return {}
      this.deps.logger.warn(SCOPE, "file not read", { error: errorLabel(err) })
      return null
    }
    if (sealed === null) this.deps.logger.warn(SCOPE, "file not read", { error: NOT_A_VAULT })
    return sealed
  }

  /** Replaces the file. Throws VaultError when it cannot, with the words `failed` has for the code of what went wrong. */
  private write(sealed: SealedKeys, failed: (code: string) => string): void {
    try {
      this.replace(sealed)
    } catch (err) {
      throw new VaultError(failed(errorLabel(err)), { cause: err })
    }
  }

  /**
   * Replaces the file with one that holds these keys: written beside it and renamed, so the file is whole at every moment,
   * and nothing written stays beside it once that fails. Throws what the file system threw, whose code is all a log may hold of it.
   */
  private replace(sealed: SealedKeys): void {
    const beside = `${this.file}.tmp`
    // Written as a new file alone: one left there that cannot be removed could not be renamed either, and would keep what is written.
    removeLeftBehind(beside)
    try {
      fs.writeFileSync(beside, `${JSON.stringify(sealed, null, 2)}\n`, { mode: 0o600 })
      fs.renameSync(beside, this.file)
    } catch (err) {
      // What was written holds every entry, the one whose caller is told that it was not saved among them.
      removeLeftBehind(beside)
      throw err
    }
  }
}
