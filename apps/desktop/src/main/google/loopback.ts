import { createServer } from "node:http"
import { SignInError } from "./oauth"

/** How long the user has to sign in and allow, in milliseconds. */
export const CONSENT_LIMIT_MS = 300_000

/** Where Google's answer comes back through the system browser, as RFC 8252 has a desktop app take it: a listener for one request. */
export interface Loopback {
  /** The address the listener reports it is bound to, which is "127.0.0.1": never every interface. */
  host: string
  /** `http://127.0.0.1:<port>` and the path: never `localhost`. */
  redirectUri: string
  /** The query of the first GET on the path; rejects at the limit, and when closed before one came. */
  callback: Promise<string>
  close(): void
}

// The IPv4 literal: no name that could resolve elsewhere, and no interface another machine reaches.
const LOOPBACK = "127.0.0.1"
// The page is kept nowhere, runs nothing, tells no site where the browser was, and leaves no connection open.
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "referrer-policy": "no-referrer",
  connection: "close"
}

/**
 * Listens at a port the system picks for the answer the browser brings back: the first GET on `path` is answered with `page`, which
 * repeats nothing of it, and ends the listener. Anything else is answered 404 and ends nothing.
 */
export function openLoopback({
  path,
  limitMs,
  page,
  setTimer
}: {
  path: string
  limitMs: number
  page: string
  setTimer(fn: () => void, ms: number): () => void
}): Promise<Loopback> {
  let answer: (query: string) => void = () => {}
  let fail: (err: Error) => void = () => {}
  const callback = new Promise<string>((resolve, reject) => {
    answer = resolve
    fail = reject
  })
  // The opener reads a rejection once it awaits the answer, which may be later: until then it does not count as unhandled.
  void callback.catch(() => {})
  let cancelLimit = (): void => {}
  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? "", `http://${LOOPBACK}`)
    // A browser asks for /favicon.ico as well, and anything on this Mac can knock.
    if (request.method !== "GET" || url?.pathname !== path) {
      response.writeHead(404, { connection: "close" }).end()
      return
    }
    // The page goes out before the connections are closed, and no new one is taken meanwhile.
    response.writeHead(200, PAGE_HEADERS).end(page, () => server.closeAllConnections())
    answer(url.search.slice(1))
    cancelLimit()
    server.close()
  })
  const end = (err: Error): void => {
    fail(err)
    cancelLimit()
    server.close()
    server.closeAllConnections()
  }
  return new Promise((resolve, reject) => {
    const refuse = (err: Error): void => {
      reject(err)
      end(err)
    }
    server.on("error", refuse)
    server.listen({ host: LOOPBACK, port: 0, exclusive: true }, () => {
      const bound = server.address()
      // Only a listener on a pipe would report a string, and only a closed one nothing.
      if (typeof bound !== "object" || bound === null) return refuse(new Error("the listener reported no port"))
      cancelLimit = setTimer(() => end(new SignInError("timed_out", `no answer came back in ${limitMs} ms`)), limitMs)
      resolve({
        host: bound.address,
        redirectUri: `http://${bound.address}:${bound.port}${path}`,
        callback,
        close: () => end(new SignInError("cancelled", "the listener was closed before an answer came back"))
      })
    })
  })
}
