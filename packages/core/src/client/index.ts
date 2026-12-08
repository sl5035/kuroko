import { type Client, createClient, type MethodResult, PROTOCOL_VERSION, RpcError } from "@kuroko/protocol"
import { connectUnixSocket } from "../platform/unixSocket"

export { redact } from "../platform/logger"
export { defaultHome, homePaths, type HomePaths } from "../platform/paths"

/** A connection to a core that has answered its hello. */
export interface CoreConnection extends Client {
  /** What the core answered to `hello`: its versions, and the id of its process, which tells which core this is. */
  readonly hello: MethodResult<"hello">
  /** Bytes this side was given to send that are not yet written to the core: they pile up while the core does not read. */
  bufferedAmount(): number
}

/**
 * Connects to the core serving a socket and completes `hello` under the caller's name.
 * Rejects with the system's error (ENOENT, ECONNREFUSED) when no core listens, and with RpcError `version_mismatch` when versions differ.
 */
export async function connectCore(options: { socketPath: string; client: string }): Promise<CoreConnection> {
  const socket = await connectUnixSocket(options.socketPath)
  const client = createClient(socket)
  let hello: MethodResult<"hello">
  try {
    hello = await client.call("hello", { client: options.client, protocolVersion: PROTOCOL_VERSION })
    const { protocolVersion } = hello
    // A core that answers at all has accepted this side's version; this catches one that reports another all the same.
    if (protocolVersion !== PROTOCOL_VERSION) {
      throw new RpcError("version_mismatch", `the core speaks protocol version ${protocolVersion}, this client ${PROTOCOL_VERSION}`, {
        details: { coreProtocolVersion: protocolVersion, clientProtocolVersion: PROTOCOL_VERSION }
      })
    }
  } catch (err) {
    client.close()
    throw err
  }
  return { ...client, hello, bufferedAmount: () => socket.bufferedAmount() }
}
