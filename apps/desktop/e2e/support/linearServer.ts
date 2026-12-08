import { once } from "node:events"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { text } from "node:stream/consumers"
import { answerLinear } from "@kuroko/core/linear-stand-in"

/** A request the Linear stand-in answered: its path, and the key it carried. */
export interface LinearRequest {
  path: string
  authorization: string | null
}

export interface LinearStandInServer {
  /** The address a core is given in place of Linear's own, as `sources.endpoints` holds it. */
  url: string
  /** Every request answered from the workspace, in the order they came; a request answered with a 404 is not among them. */
  requests(): LinearRequest[]
}

/** Serves the made-up Linear workspace, as a sync finds it, at `POST /graphql` on this Mac; any other request is a 404. */
export async function linearStandInServer(): Promise<{ linear: LinearStandInServer; close(): Promise<void> }> {
  const answered: LinearRequest[] = []

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const body = await text(request)
    const { pathname } = new URL(request.url ?? "/", "http://localhost")
    if (request.method !== "POST" || pathname !== "/graphql") {
      response.writeHead(404).end()
      return
    }
    // Never the workspace afterwards: the stand-in refuses a cursor that its other moment gave, and a read refused so fails for good.
    const reply = answerLinear(body, "before")
    answered.push({ path: pathname, authorization: request.headers.authorization ?? null })
    response.writeHead(reply.status, reply.headers).end(reply.body)
  }

  const server = http.createServer((request, response) => {
    // A request whose body broke off, as one of a core that was killed does, has nobody to answer.
    void serve(request, response).catch(() => response.destroy())
  })
  server.listen(0, "localhost")
  await once(server, "listening")
  const { port } = server.address() as AddressInfo
  return {
    linear: { url: `http://localhost:${port}`, requests: () => [...answered] },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
