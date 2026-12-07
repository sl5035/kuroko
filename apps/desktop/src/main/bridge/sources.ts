import { METHODS } from "@kuroko/protocol"
import type { SourceRemoveReply } from "../../shared/ipc"
import type { SourceAccounts } from "../sources/accounts"

// The protocol's own schema of an account's id, and of nothing beside it: what a window sends is held to what the core would take.
const REMOVED_SCHEMA = METHODS["sources.remove"].params

export interface SourceRequests {
  /** Removes the account a window names. */
  remove(input: unknown): Promise<SourceRemoveReply>
}

/**
 * What a window may ask of the accounts of sources: to remove one. It is answered with how that went and never with a
 * credential. What an account is and does it asks the core.
 */
export function sourceRequests(accounts: SourceAccounts): SourceRequests {
  return {
    async remove(input) {
      const request = REMOVED_SCHEMA.safeParse(input)
      return request.success ? accounts.remove(request.data) : { ok: false, error: { code: "invalid_params" } }
    }
  }
}
