import { once } from "node:events"
import http, { type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { text } from "node:stream/consumers"
import { answerSlack } from "@kuroko/core/slack-stand-in"
import { SLACK_WORKSPACE } from "@kuroko/core/slack-workspace"

/** A request the Slack stand-in answered: its verb, its path, and the authorization it carried. */
export interface SlackRequest {
  method: string
  path: string
  authorization: string | null
}

export interface SlackStandInServer {
  /** The address a core is given in place of Slack's own, as `sources.endpoints` holds it. */
  url: string
  /** The IP address its server is bound to, as the server gives it once listening. */
  address: string
  /** Every request answered from the workspace, in the order they came; a request answered with a 404 is not among them. */
  requests(): SlackRequest[]
}

/**
 * Serves the made-up Slack workspace as it stands at the moment of each request, at Slack's paths on this Mac; any other
 * request is a 404.
 */
export async function slackStandInServer(): Promise<{ slack: SlackStandInServer; close(): Promise<void> }> {
  const answered: SlackRequest[] = []
  const server = http.createServer((request, response) => {
    // A request whose body broke off, as one of a core that was killed does, has nobody to answer.
    void serve(request, response).catch(() => response.destroy())
  })
  server.listen(0, "localhost")
  await once(server, "listening")
  const { address, port } = server.address() as AddressInfo
  const url = `http://localhost:${port}`

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    // Read to its end though nothing in it counts, so that a request whose body broke off is found here and not answered.
    await text(request)
    const method = request.method ?? ""
    const asked = `${url}${request.url ?? "/"}`
    // As of the moment asked, as Slack answers, since the core asks on the real clock. Its reach of 90 days back from that
    // clock soon leaves the workspace's messages behind, so a test of the whole app reads none of them.
    const reply = answerSlack({ method, url: asked }, SLACK_WORKSPACE, Date.now())
    if (reply === undefined) {
      response.writeHead(404).end()
      return
    }
    answered.push({ method, path: new URL(asked).pathname, authorization: request.headers.authorization ?? null })
    response.writeHead(reply.status, reply.headers).end(reply.body)
  }

  return {
    slack: { url, address, requests: () => [...answered] },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
  }
}
