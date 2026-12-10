import type { SourceName, SourceSecretSlot } from "@kuroko/protocol"
import { z } from "zod"
import type { Clock } from "../../platform/clock"
import type { Http } from "../../platform/http"
import type { CheckResult, Connector } from "../contract"
import { AuthFailedError } from "../errors"
import { CALENDAR_SCOPE, googleAddresses, refreshAccessToken, type GoogleCredential } from "./token"

/** The source's name, as the protocol lists it. */
export const GOOGLE_SOURCE = "google" satisfies SourceName

/** An account's own options: none, since what is read is the calendar's window and nothing is chosen. */
export const googleOptionsSchema = z.strictObject({})

export interface GoogleConnectorOptions {
  http: Http
  clock: Clock
  /** The account's three secrets. They are asked for before each check, and what this rejects with is passed on. */
  credential(): Promise<GoogleCredential>
  /** Where requests go in place of Google's own addresses. */
  baseUrl?: string
}

/** Checks the grant by refreshing it; it has no stream and reads nothing through `sync`. */
export function createGoogleConnector(options: GoogleConnectorOptions): Connector {
  const { http, clock, credential, baseUrl } = options
  return {
    source: GOOGLE_SOURCE,
    capabilities: { incremental: false, fidelity: "mirror", push: false, listed: [], pollSeconds: 300 },
    check: async (signal) => checkGrant({ http, clock }, googleAddresses(baseUrl).token, await credential(), signal),
    streams: () => Promise.resolve([]),
    // Nothing of Google enters the event log: its calendar is never read as a stream's events.
    async *sync() {}
  }
}

/** The account's three secrets, read through a connector's `secret`. */
export async function googleCredential(secret: (slot: SourceSecretSlot<"google">) => Promise<string>): Promise<GoogleCredential> {
  return { clientId: await secret("clientId"), clientSecret: await secret("clientSecret"), refreshToken: await secret("refreshToken") }
}

/** What one refresh says of the grant: refused, granted without the calendar's scope, or good; and whom it acts as. */
async function checkGrant(
  seams: { http: Http; clock: Clock },
  url: string,
  credential: GoogleCredential,
  signal: AbortSignal
): Promise<CheckResult> {
  try {
    const { scopes, identity } = await refreshAccessToken(seams, url, credential, signal)
    // A reply that names no scope says nothing against the calendar's, which a read of it then tries.
    const lacking = scopes !== null && !scopes.includes(CALENDAR_SCOPE)
    return { problem: lacking ? "forbidden" : null, identity, missing: lacking ? [CALENDAR_SCOPE] : [], containers: [], expiresAt: null }
  } catch (err) {
    // A refused grant names nobody: only a new sign-in mends it.
    if (err instanceof AuthFailedError) return { problem: "auth_failed", identity: null, missing: [], containers: [], expiresAt: null }
    throw err
  }
}
