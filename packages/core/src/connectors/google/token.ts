import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http, RateProfile } from "../../platform/http"
import { personRef } from "../contract"
import { AuthFailedError, SchemaDriftError } from "../errors"
import { readBody, replyError, send, type Reply } from "../transport"

const TOKEN_HOST = "oauth2.googleapis.com"
const CALENDAR_HOST = "calendarmcp.googleapis.com"

/** Every host Google is reached at: its token endpoint and its calendar server. */
export const GOOGLE_HOSTS: readonly string[] = [CALENDAR_HOST, TOKEN_HOST]
/** Google sends no header that tells of a budget: a 429 limits, and a time is kept only from a `retry-after`. */
export const GOOGLE_RATE_PROFILE: RateProfile = { budgets: [], resourceHeader: null, resetUnit: "seconds", limitedUntilReset: false }
/** The one scope the calendar's read needs: it views events and changes nothing. */
export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly"
/** An access token with less than this left, in milliseconds, is refreshed before it is used. */
export const TOKEN_MARGIN_MS = 60_000

const SOURCE = "google"
const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
// What the token endpoint answers, in RFC 6749's words and Google's own, for a grant or a client it no longer takes: only a
// new sign-in mends one.
const REFUSALS: ReadonlySet<string> = new Set(["invalid_grant", "invalid_client", "deleted_client", "unauthorized_client"])
// Google's pages give the issuer of its ID tokens in both forms.
const ISSUERS: ReadonlySet<string> = new Set(["https://accounts.google.com", "accounts.google.com"])
const BASE64URL = /^[A-Za-z0-9_-]+$/

// What the token endpoint sends, read with `z.object`: a member it gains is the endpoint growing.
const grantSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: z.number().positive(),
  scope: z.string().optional(),
  id_token: z.string().optional()
})
const refusalSchema = z.object({ error: z.string() })
const claimsSchema = z.object({
  iss: z.string(),
  aud: z.string(),
  sub: z.string().min(1),
  email: z.string().min(1).optional(),
  email_verified: z.boolean().optional()
})

/** Where Google's token endpoint, its revocation and its calendar server are reached. */
export interface GoogleAddresses {
  token: string
  revoke: string
  calendar: string
}

/** Google's own three addresses, or with a stand-in's address `${base}/token`, `${base}/revoke` and `${base}/mcp/v1`. */
export function googleAddresses(baseUrl?: string): GoogleAddresses {
  if (baseUrl === undefined) {
    return { token: `https://${TOKEN_HOST}/token`, revoke: `https://${TOKEN_HOST}/revoke`, calendar: `https://${CALENDAR_HOST}/mcp/v1` }
  }
  const base = baseUrl.replace(/\/+$/, "")
  return { token: `${base}/token`, revoke: `${base}/revoke`, calendar: `${base}/mcp/v1` }
}

/** A Google account's secrets: the id and the secret of the user's own client, and the grant its sign-in took. */
export interface GoogleCredential {
  clientId: string
  clientSecret: string
  refreshToken: string
}

export interface AccessToken {
  value: string
  /** When it stops working, in epoch milliseconds by the clock it was taken on. */
  expiresAt: number
  /** The scopes Google's reply says it granted; null when the reply named none. */
  scopes: string[] | null
  /** Who the grant acts as, from the reply's ID token where it holds one issued to this client; else null. */
  identity: { ref: string; name: string } | null
}

/** One refresh. AuthFailedError for a grant or a client Google refuses; the transport's errors otherwise. No message holds a token. */
export async function refreshAccessToken(
  seams: { http: Http; clock: Clock },
  url: string,
  credential: GoogleCredential,
  signal: AbortSignal
): Promise<AccessToken> {
  const { clientId, clientSecret, refreshToken } = credential
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: clientId,
    client_secret: clientSecret
  })
  const reply = await send(seams, { url, method: "POST", headers: FORM_HEADERS, body: form.toString() }, signal)
  // Google refuses a grant with a 400, which the status alone would read as a reply out of shape.
  if (refused(reply)) throw new AuthFailedError()
  const failure = replyError(reply)
  if (failure !== null) throw failure
  const granted = readBody(reply, grantSchema)
  return {
    value: granted.access_token,
    expiresAt: seams.clock.now() + granted.expires_in * 1000,
    scopes: granted.scope === undefined ? null : granted.scope.split(" ").filter((scope) => scope !== ""),
    identity: granted.id_token === undefined ? null : identityOf(granted.id_token, clientId)
  }
}

/** Asks Google to revoke the grant. It hands its request to the HTTP seam before it awaits anything; a 400 counts as already revoked. */
export async function revokeGrant(
  seams: { http: Http; clock: Clock },
  url: string,
  refreshToken: string,
  signal: AbortSignal
): Promise<void> {
  // Sent before anything is awaited: the removal of an account takes Google's hosts off the allow-list straight after this call.
  const reply = await send(
    seams,
    { url, method: "POST", headers: FORM_HEADERS, body: new URLSearchParams({ token: refreshToken }).toString() },
    signal
  )
  // Google answers 400 for a token it does not hold: the grant has ended either way.
  if (reply.status === 400) return
  const failure = replyError(reply)
  if (failure !== null) throw failure
}

/** The access tokens of the core's Google accounts, in memory only. */
export interface AccessTokens {
  /**
   * The account's token while at least TOKEN_MARGIN_MS of it is left and it was taken for this refresh token; else a fresh one,
   * one refresh at a time: a call made while a refresh runs shares it, on the signal of the call that began it.
   */
  get(accountId: string, credential: GoogleCredential, url: string, signal: AbortSignal): Promise<AccessToken>
  /** Forgets the account's token: after a 401, when its grant is refused, and when the account goes. */
  drop(accountId: string): void
}

/** What is held of one account: the refresh that took its token, or takes it still. */
interface Held {
  /** The refresh token the access token is taken with. */
  refreshToken: string
  taking: Promise<AccessToken>
  /** The token once the refresh has taken it; null while it runs. */
  token: AccessToken | null
}

export function createAccessTokens(seams: { http: Http; clock: Clock }): AccessTokens {
  const held = new Map<string, Held>()
  return {
    get(accountId, credential, url, signal) {
      const own = held.get(accountId)
      if (own !== undefined && own.refreshToken === credential.refreshToken) {
        if (own.token === null) return own.taking
        if (own.token.expiresAt - seams.clock.now() >= TOKEN_MARGIN_MS) return Promise.resolve(own.token)
      }
      const fresh: Held = { refreshToken: credential.refreshToken, taking: refreshAccessToken(seams, url, credential, signal), token: null }
      held.set(accountId, fresh)
      fresh.taking.then(
        (token) => {
          fresh.token = token
        },
        // A refresh that failed is not kept, so that the next call asks again.
        () => {
          if (held.get(accountId) === fresh) held.delete(accountId)
        }
      )
      return fresh.taking
    },
    drop(accountId) {
      held.delete(accountId)
    }
  }
}

/** Whether a reply is Google's refusal of the grant or of the client: a 400 or a 401 whose `error` names one. */
function refused(reply: Reply): boolean {
  if (reply.status !== 400 && reply.status !== 401) return false
  try {
    return REFUSALS.has(readBody(reply, refusalSchema).error)
  } catch (err) {
    // A body that names no error says nothing: the status then decides.
    if (err instanceof SchemaDriftError) return false
    throw err
  }
}

/** Who an ID token Google issued to this client names; null for one issued to another or by another, or that cannot be read. */
function identityOf(idToken: string, clientId: string): AccessToken["identity"] {
  const parts = idToken.split(".")
  const payload = parts.length === 3 ? parts[1] : undefined
  if (payload === undefined || !BASE64URL.test(payload)) return null
  // Its signature is not checked: it came over TLS from the token endpoint, in answer to Kuroko's own request.
  const claims = claimsSchema.safeParse(jsonOrNothing(Buffer.from(payload, "base64url").toString()))
  if (!claims.success || !ISSUERS.has(claims.data.iss) || claims.data.aud !== clientId) return null
  const { sub, email, email_verified: verified } = claims.data
  // An address Google does not vouch for may be anyone's, so the person is then named by their id.
  return { ref: personRef(SOURCE, sub), name: verified === false || email === undefined ? sub : email }
}

/** A text read as JSON; undefined for one that is none. */
function jsonOrNothing(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // The parser's message quotes the text: what is no JSON names nobody, and nothing of it is kept.
    return undefined
  }
}
