import type { BaseWindow } from "electron"
import { METHODS } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { SourceConnectReply, SourceCredentialReply, SourceFolderReply, SourceRemoveReply } from "../../shared/ipc"
import type { SourceAccounts } from "../sources/accounts"
import { connectChosenFolder, FOLDER_SOURCE } from "../sources/folder"

// The protocol's own schemas, so that what a window sends is held to what the core would take: an account's id and the secrets
// as a credential is offered to the core, a source and a label as an account is made with them, and an id with nothing beside it.
const REPLACED_SCHEMA = METHODS["sources.replaceCredential"].params
const CONNECTED_SCHEMA = METHODS["sources.connect"].params
  .pick({ source: true, label: true })
  .extend({ secrets: REPLACED_SCHEMA.shape.secrets })
const REMOVED_SCHEMA = METHODS["sources.remove"].params
// A window sends at most a label for a folder: the folder itself is the one chosen in the shell's own dialog.
const FOLDER_SCHEMA = METHODS["sources.connect"].params.pick({ label: true })

export interface SourceRequests {
  /** Connects an account of the source a window names, with the credential it sends: of any source but Google and a folder. */
  connect(input: unknown): Promise<SourceConnectReply>
  /** Connects a folder chosen in the shell's own dialog over the window that asked, under the label a window sends if any. */
  addFolder(input: unknown, window: BaseWindow): Promise<SourceFolderReply>
  /** Hands the credential a window sends to the account it names, in place of that account's own. */
  replaceCredential(input: unknown): Promise<SourceCredentialReply>
  /** Removes the account a window names. */
  remove(input: unknown): Promise<SourceRemoveReply>
}

/** What a window is told of a credential the shell cannot take as one: nothing of what was sent is said back. */
function unusable(): { ok: false; message: string } {
  return {
    ok: false,
    message: t("Kuroko can't use that as a credential. Paste it again as the source shows it: 1,024 characters at most, on one line.")
  }
}

/**
 * What a window may ask of the accounts of sources: to connect one, to add a folder as one, to replace the credential of one, and
 * to remove one. It is answered with how that went and never with a credential. What an account is and does it asks the core.
 */
export function sourceRequests(accounts: SourceAccounts): SourceRequests {
  return {
    async connect(input) {
      const request = CONNECTED_SCHEMA.safeParse(input)
      if (!request.success) return unusable()
      // A Google credential is a grant that only the shell's sign-in makes, so that no window holds its token.
      // A folder's account takes its folder from the shell's own dialog alone, never from what a window sends.
      return request.data.source === "google" || request.data.source === FOLDER_SOURCE
        ? { ok: false, error: { code: "invalid_params" } }
        : accounts.connect(request.data)
    },
    async addFolder(input, window) {
      const request = FOLDER_SCHEMA.safeParse(input)
      return request.success ? connectChosenFolder(accounts, window, request.data.label) : { ok: false, error: { code: "invalid_params" } }
    },
    async replaceCredential(input) {
      const request = REPLACED_SCHEMA.safeParse(input)
      return request.success ? accounts.replaceCredential(request.data) : unusable()
    },
    async remove(input) {
      const request = REMOVED_SCHEMA.safeParse(input)
      return request.success ? accounts.remove(request.data) : { ok: false, error: { code: "invalid_params" } }
    }
  }
}
