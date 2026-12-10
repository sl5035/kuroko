import { METHODS, SECRET_VALUE_SCHEMA } from "@kuroko/protocol"
import { t } from "../../shared/i18n"
import type { GoogleConnectReply } from "../../shared/ipc"
import type { GoogleSignIn } from "../google/signIn"

// The protocol's own schema of a secret for each half of the client, in an object that takes nothing else: the grant's token comes
// from the sign-in alone. The object is a connection's with none of its members, since the app would pack a zod the shell imported.
const CLIENT_SCHEMA = METHODS["sources.connect"].params
  .pick({})
  .extend({ clientId: SECRET_VALUE_SCHEMA, clientSecret: SECRET_VALUE_SCHEMA })

export interface GoogleRequests {
  /** Signs in to Google with the client a window sends, and connects the account of the grant. */
  connect(input: unknown): Promise<GoogleConnectReply>
}

/** What a window may ask of the sign-in with Google: to connect an account with a client of the user's. It never answers with a token. */
export function googleRequests(signIn: Pick<GoogleSignIn, "connect">): GoogleRequests {
  return {
    async connect(input) {
      const client = CLIENT_SCHEMA.safeParse(input)
      if (client.success) return signIn.connect(client.data)
      // Nothing of what was sent is said back.
      return {
        ok: false,
        message: t(
          "Kuroko can't use that as a client ID and secret. Paste them again as Google shows them: 1,024 characters at most each, on one line."
        )
      }
    }
  }
}
