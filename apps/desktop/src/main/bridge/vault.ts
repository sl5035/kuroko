import { METHODS, SECRET_VALUE_SCHEMA } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { VaultReply } from "../../shared/ipc"
import { type Vault, VaultError } from "../vault/vault"

// The protocol's own schemas of a key's name and of a key: what a window sends is held to what the core would take.
// A window removes a key by its name alone, and saves one that is a key: only the shell tells the core to forget one.
const REMOVED_SCHEMA = METHODS["secrets.set"].params.pick({ name: true })
const SAVED_SCHEMA = REMOVED_SCHEMA.extend({ value: SECRET_VALUE_SCHEMA })

export interface VaultRequests {
  /** Saves the key a window sends under the name it sends. */
  set(input: unknown): VaultReply
  /** Removes the key saved under the name a window sends. */
  remove(input: unknown): VaultReply
}

/** What became of a change to the vault: done, or the words the vault has for the user. Any other failure is thrown on. */
function replyTo(change: () => void): VaultReply {
  try {
    change()
  } catch (err) {
    if (!(err instanceof VaultError)) throw err
    return { ok: false, message: err.message }
  }
  return { ok: true }
}

/**
 * What a window may ask of the vault: to save a key, and to remove one. It is answered with how that went and never
 * with a key. Which keys exist it asks the core, which is handed each change.
 */
export function vaultRequests(vault: Pick<Vault, "set" | "remove">): VaultRequests {
  return {
    set(input) {
      const key = SAVED_SCHEMA.safeParse(input)
      if (!key.success) {
        return {
          ok: false,
          message: t("Kuroko can't use that as a key. Paste it again as your provider shows it: 500 characters at most, on one line.")
        }
      }
      return replyTo(() => vault.set(key.data.name, key.data.value))
    },
    remove(input) {
      const key = REMOVED_SCHEMA.safeParse(input)
      if (!key.success) {
        return {
          ok: false,
          message: t("Kuroko can't tell which key to remove. Close the settings window, open it again, then remove the key.")
        }
      }
      return replyTo(() => vault.remove(key.data.name))
    }
  }
}
