import { createHash, timingSafeEqual } from "node:crypto"
import { SECRET_VALUE_SCHEMA } from "@kuroko/protocol"
import type { GoogleSignInFailure } from "../../shared/ipc"

export const AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
/** The one address the shell sends a request to. */
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
/** Who Google names as the issuer of its answers, as RFC 9207 has a server do. */
export const ISSUER = "https://accounts.google.com"
/** Where on the listener Google's answer comes back. */
export const CALLBACK_PATH = "/oauth2/callback"
/** The one scope the calendar's read needs: it views events and changes nothing. */
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly"
/** Who the account is, and a view of its calendar's events: each only reads. */
export const SIGN_IN_SCOPES = ["openid", "email", CALENDAR_SCOPE] as const
/** How long Google's token endpoint has to answer the exchange, in milliseconds. */
export const EXCHANGE_LIMIT_MS = 30_000

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
// RFC 6749's words, and Google's own, for a grant or a client the token endpoint does not take: only another sign-in mends one.
const REFUSALS: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client", "deleted_client", "unauthorized_client"])
// A state of this sign-in's: 32 bytes in base64url. Checked before the comparison, which takes two runs of bytes of one length.
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/

/** Why a sign-in ended with no grant. Its message holds nothing the browser or Google sent, and nothing sent to Google. */
export class SignInError extends Error {
  override name = "SignInError"
  constructor(
    readonly code: GoogleSignInFailure,
    message: string
  ) {
    super(message)
  }
}

/** Sends to TOKEN_ENDPOINT alone, following no redirect. */
export type PinnedFetch = (url: typeof TOKEN_ENDPOINT, init: RequestInit) => Promise<Response>

/** Wraps a fetch so that every address but TOKEN_ENDPOINT is refused before anything is sent, and `redirect` is "error". */
export function pinnedFetch(fetch: typeof globalThis.fetch): PinnedFetch {
  return async (url, init) => {
    // The type says as much, and this holds where a cast got past it.
    if (url !== TOKEN_ENDPOINT) throw new Error(`the sign-in sends a request to ${TOKEN_ENDPOINT} alone`)
    return fetch(url, { ...init, redirect: "error" })
  }
}

/** pinnedFetch on the runtime's own fetch: the one place in the shell that names the global `fetch`. */
export function googleTokenFetch(): PinnedFetch {
  return pinnedFetch(fetch)
}

/** The 43-character base64url text of 32 random bytes: a verifier, or a state. */
export function randomToken(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url")
}

/** base64url(SHA-256(verifier)). */
export function codeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url")
}

/** The address of Google's consent page that the system browser opens. The exchange names `redirectUri` again, byte for byte. */
export function authorizationUrl(request: { clientId: string; redirectUri: string; state: string; verifier: string }): string {
  const url = new URL(AUTHORIZATION_ENDPOINT)
  url.search = new URLSearchParams({
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    response_type: "code",
    scope: SIGN_IN_SCOPES.join(" "),
    state: request.state,
    code_challenge: codeChallenge(request.verifier),
    code_challenge_method: "S256",
    // A desktop client is given a refresh token anyway; at a reconnect the consent shows every box again, one left unticked included.
    access_type: "offline",
    prompt: "consent"
  }).toString()
  return url.href
}

/** The code Google's answer carries, once its state is this sign-in's and no other issuer is named; SignInError otherwise. */
export function readCallback(query: string, expectedState: string): { code: string } {
  const answer = new URLSearchParams(query)
  // The state first: nothing else an answer says is acted on unless it is this sign-in's, an error included.
  const [state, ...moreStates] = answer.getAll("state")
  const ours =
    state !== undefined &&
    moreStates.length === 0 &&
    STATE_PATTERN.test(state) &&
    timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))
  if (!ours) throw new SignInError("state_mismatch", "the answer did not carry this sign-in's state")
  // RFC 9207 asks a client to refuse an answer without `iss` from a server that sends it, as Google says it does; its section 1
  // says a client of one authorization server is out of reach of the mix-up that guards against, so such an answer is taken.
  const issuers = answer.getAll("iss")
  if (issuers.length > 1 || (issuers.length === 1 && issuers[0] !== ISSUER)) {
    throw new SignInError("issuer_mismatch", "the answer named an issuer other than Google")
  }
  if (answer.has("error")) {
    // access_denied is the user's Cancel on Google's page; any other error is Google's refusal, such as an administrator's policy.
    throw answer.get("error") === "access_denied"
      ? new SignInError("cancelled", "the user cancelled on Google's page")
      : new SignInError("refused", "Google refused the sign-in")
  }
  const [code, ...moreCodes] = answer.getAll("code")
  if (code === undefined || code === "" || moreCodes.length > 0)
    throw new SignInError("bad_response", "the answer carried no code, or more than one")
  return { code }
}

/** The grant's refresh token and the scopes Google says it granted; SignInError for anything else. */
export async function exchangeCode(
  fetch: PinnedFetch,
  request: { clientId: string; clientSecret: string; code: string; verifier: string; redirectUri: string },
  signal: AbortSignal
): Promise<{ refreshToken: string; scopes: string[] }> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: request.code,
    code_verifier: request.verifier,
    redirect_uri: request.redirectUri,
    client_id: request.clientId,
    // Google's page calls a desktop client's secret optional, and its token endpoint refuses an exchange without one.
    client_secret: request.clientSecret
  })
  let status: number
  let text: string
  try {
    const response = await fetch(TOKEN_ENDPOINT, { method: "POST", headers: FORM_HEADERS, body: form.toString(), signal })
    status = response.status
    text = await response.text()
  } catch {
    // Not reached, cut off, or given up at the limit: nothing was said of the grant, and what was thrown names nobody.
    throw new SignInError("unavailable", "Google's token endpoint gave no answer")
  }
  if (status === 429 || status >= 500) throw new SignInError("unavailable", `Google's token endpoint answered ${status}`)
  const body = jsonOrNothing(text)
  if ((status === 400 || status === 401) && REFUSALS.has(errorOf(body))) {
    throw new SignInError("refused", `Google's token endpoint refused the grant or the client with ${status}`)
  }
  const granted = status === 200 ? grantOf(body) : null
  if (granted === null) throw new SignInError("bad_response", `Google's token endpoint answered ${status} with no grant Kuroko can keep`)
  return granted
}

/**
 * The refresh token and the scopes of a grant as Google's token endpoint answers an exchange; null for any other answer, and for a
 * refresh token the vault and the core would not take as a secret.
 */
function grantOf(body: unknown): { refreshToken: string; scopes: string[] } | null {
  if (typeof body !== "object" || body === null) return null
  const { access_token: access, token_type: type, expires_in: expiresIn, refresh_token: refresh, scope } = body as Record<string, unknown>
  const refreshToken = SECRET_VALUE_SCHEMA.safeParse(refresh)
  const shaped =
    typeof access === "string" &&
    access !== "" &&
    typeof type === "string" &&
    type.toLowerCase() === "bearer" &&
    typeof expiresIn === "number" &&
    Number.isFinite(expiresIn) &&
    expiresIn > 0 &&
    typeof scope === "string"
  if (!shaped || !refreshToken.success) return null
  return { refreshToken: refreshToken.data, scopes: scope.split(" ").filter((granted) => granted !== "") }
}

/** The `error` an answer of the token endpoint names, or "" where it names none. */
function errorOf(body: unknown): string {
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : ""
}

/** A text read as JSON; undefined for one that is none. */
function jsonOrNothing(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text: what is no JSON is read by its status alone, and nothing of it is kept.
    return undefined
  }
}
