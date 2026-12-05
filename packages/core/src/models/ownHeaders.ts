import type { Fetch } from "../platform/http"

// What an SDK says of itself: nothing a provider acts on. Every other header of a request is the adapter's own.
const SAID_OF_THE_SDK = /^(user-agent|x-stainless-.+)$/

/**
 * The fetch an adapter hands its SDK, which sends each request with the adapter's own headers and no other the SDK wrote.
 * An SDK adds the header lines it finds in a variable of the environment, the key's own line among them, and has no way to be told not to.
 */
export function withOwnHeaders(fetch: Fetch, own: Readonly<Record<string, string>>): Fetch {
  return (input, init) => {
    const written = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const headers = new Headers(own)
    for (const [name, value] of written) {
      if (SAID_OF_THE_SDK.test(name)) headers.set(name, value)
    }
    return fetch(input, { ...init, headers })
  }
}
