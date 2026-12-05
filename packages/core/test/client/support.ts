import { JSON_RPC_REQUEST_SCHEMA, type JsonRpcRequest } from "@kuroko/protocol"
import { onTestFinished } from "vitest"
import { listenUnixSocket, type SocketConnection } from "../../src/platform/unixSocket"
import { FakeClock } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"

export interface StandInCore {
  socketPath: string
  /** Every request received so far, oldest first. */
  requests: JsonRpcRequest[]
  /** Resolves once a client's connection has closed. */
  connectionClosed: Promise<void>
}

/** A server on a socket of the test's own that leaves the answer to each request to `respond`; closed when the test finishes. */
export async function standInCore(respond: (request: JsonRpcRequest, connection: SocketConnection) => void): Promise<StandInCore> {
  const { paths } = ownTempHome()
  const requests: JsonRpcRequest[] = []
  let markClosed = (): void => {}
  const connectionClosed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const serve = (connection: SocketConnection): void => {
    connection.onClose(() => markClosed())
    connection.onMessage((data) => {
      if (typeof data !== "string") throw new Error("the stand-in core expects text frames only")
      const request = JSON_RPC_REQUEST_SCHEMA.parse(JSON.parse(data))
      requests.push(request)
      respond(request, connection)
    })
  }
  const server = await listenUnixSocket(paths.socket, serve, new FakeClock())
  onTestFinished(() => server.close())
  return { socketPath: paths.socket, requests, connectionClosed }
}
