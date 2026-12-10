import { t } from "../../shared/i18n"
import type { GoogleConnectReply, GoogleSignInFailure } from "../../shared/ipc"
import { errorLabel, type Logger } from "../services/logger"
import type { SourceAccounts } from "../sources/accounts"
import { CONSENT_LIMIT_MS, openLoopback } from "./loopback"
import {
  authorizationUrl,
  CALENDAR_SCOPE,
  CALLBACK_PATH,
  EXCHANGE_LIMIT_MS,
  exchangeCode,
  randomToken,
  readCallback,
  SignInError,
  type PinnedFetch
} from "./oauth"

export interface GoogleSignInDeps {
  /** shell.openExternal, handed only the address this file built. */
  openExternal(url: string): Promise<void>
  /** What the code is exchanged through: Google's token endpoint, and no other address. */
  fetch: PinnedFetch
  /** The random bytes a verifier and a state are made of. */
  randomBytes(size: number): Uint8Array
  /** Runs `fn` once after `ms` milliseconds, and returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void
  /** The shell's accounts, which make a Google account and seal its credential as they do any source's, FileVault asked first. */
  sources: Pick<SourceAccounts, "connect">
  logger: Pick<Logger, "info" | "warn">
}

export interface GoogleSignIn {
  /** One sign-in at a time: a new one ends the one that waits, which answers "cancelled". */
  connect(request: { clientId: string; clientSecret: string }): Promise<GoogleConnectReply>
  /** Ends a sign-in that waits and closes its listener: at quitting. */
  close(): void
}

const SCOPE = "google"
/** How many random bytes a verifier and a state are each made of. */
const RANDOM_BYTES = 32

/** What the browser shows once Google has sent it back: the same whatever it brought, of which it repeats nothing. */
function backToKuroko(): string {
  const words = t("You can close this tab and go back to Kuroko.")
  const style = "font:16px system-ui;margin:20vh auto;max-width:28em;text-align:center"
  return `<!doctype html><meta charset="utf-8"><title>Kuroko</title><p style="${style}">${words}</p>`
}

/**
 * Signs in to Google as RFC 8252 has a desktop app do it: the consent in the system browser, PKCE and a state, a listener on
 * 127.0.0.1 for the answer, and the code exchanged at one pinned address. The grant is connected as any source's credential is.
 */
export function googleSignIn({ openExternal, fetch, randomBytes, setTimer, sources, logger }: GoogleSignInDeps): GoogleSignIn {
  // What ends the sign-in under way, until it has its grant.
  let endUnderWay: (() => void) | null = null

  /** The refresh token of the grant the user gives in the browser; rejects with SignInError, or with what the listener failed with. */
  async function grant({ clientId, clientSecret }: { clientId: string; clientSecret: string }, ended: AbortSignal): Promise<string> {
    const verifier = randomToken(randomBytes(RANDOM_BYTES))
    const state = randomToken(randomBytes(RANDOM_BYTES))
    const listener = await openLoopback({ path: CALLBACK_PATH, limitMs: CONSENT_LIMIT_MS, page: backToKuroko(), setTimer })
    const close = (): void => listener.close()
    ended.addEventListener("abort", close)
    try {
      // Ended while the listener opened: the browser is sent nowhere.
      ended.throwIfAborted()
      const { redirectUri } = listener
      await openExternal(authorizationUrl({ clientId, redirectUri, state, verifier })).catch(() => {
        throw new SignInError("unavailable", "the system browser did not open Google's consent page")
      })
      const { code } = readCallback(await listener.callback, state)
      const limit = new AbortController()
      const cancelLimit = setTimer(() => limit.abort(), EXCHANGE_LIMIT_MS)
      const exchange = { clientId, clientSecret, code, verifier, redirectUri }
      const granted = await exchangeCode(fetch, exchange, AbortSignal.any([ended, limit.signal])).finally(cancelLimit)
      // The calendar's box can be left unticked on Google's page: such a grant reads nothing Kuroko is for.
      if (!granted.scopes.includes(CALENDAR_SCOPE)) throw new SignInError("no_calendar", "Google granted no view of the calendar's events")
      return granted.refreshToken
    } finally {
      ended.removeEventListener("abort", close)
      close()
    }
  }

  return {
    async connect({ clientId, clientSecret }) {
      endUnderWay?.()
      const ended = new AbortController()
      const end = (): void => ended.abort()
      endUnderWay = end
      let refreshToken: string
      try {
        refreshToken = await grant({ clientId, clientSecret }, ended.signal)
        // Ended as its grant came: only the sign-in that ended it connects an account.
        ended.signal.throwIfAborted()
      } catch (err) {
        const known = ended.signal.aborted || err instanceof SignInError
        const failure: GoogleSignInFailure = ended.signal.aborted ? "cancelled" : err instanceof SignInError ? err.code : "unavailable"
        // A fault of the shell's own is answered as one Google's end can cause, so the log keeps its kind: a code or a name.
        logger.warn(SCOPE, "sign_in", known ? { outcome: failure } : { outcome: failure, error: errorLabel(err) })
        return { ok: false, signIn: failure }
      } finally {
        if (endUnderWay === end) endUnderWay = null
      }
      logger.info(SCOPE, "sign_in", { outcome: "ok" })
      // The shell's one FileVault check is the accounts', made before the core is asked: the account is made either way, with a notice.
      const connected = await sources.connect({ source: "google", secrets: { clientId, clientSecret, refreshToken } })
      // Google holds the grant whatever came of the account, whose failure let go of its token: only the user can end it there.
      return connected.ok ? connected : { ...connected, granted: true }
    },

    close() {
      endUnderWay?.()
    }
  }
}
