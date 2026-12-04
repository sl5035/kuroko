/**
 * Where the desktop app sends its requests when a hosted relay exists. The relay holds the real
 * provider keys; the app only carries this URL and a shared app token.
 *
 * This build has no hosted relay: both are empty, so AI answers need the user's own API key and
 * cloud transcription is off. Set them together when a relay is deployed.
 *
 * Override for development with IGPT_RELAY_URL (e.g. http://127.0.0.1:8090).
 * The token is not a secret in the cryptographic sense (it ships inside the
 * app); it exists so random internet traffic cannot use the relay, and so it
 * can be rotated together with a new build if abused.
 */
export const RELAY_URL = ""
export const APP_TOKEN = ""

/** The relay's base URL, or "" when there is none. */
export function relayHttpUrl(base?: string): string {
  return (base || RELAY_URL).replace(/\/+$/, "")
}

/** A relay can be called only with both an address (built in, or the development override) and the app token. */
export function relayAvailable(base?: string, token: string = APP_TOKEN): boolean {
  return Boolean(relayHttpUrl(base) && token)
}

export function relayWsUrl(base?: string): string {
  return relayHttpUrl(base).replace(/^http/, "ws")
}
