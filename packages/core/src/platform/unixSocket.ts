import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import { WebSocket, WebSocketServer } from "ws"
import type { Clock } from "./clock"
import { errorCode, KurokoError } from "./errors"
import { contained, onFrame } from "./websockets"

/**
 * One end of a connection on the core's own socket: text frames carry JSON-RPC, binary frames carry audio.
 * A listener that throws ends the connection, as `onClose` reports, and its error is thrown again outside the socket.
 */
export interface SocketConnection {
  send(data: string | Uint8Array): void
  close(): void
  /** Attach it as soon as the connection is handed over: a frame that arrives while nothing listens is lost. */
  onMessage(fn: (data: string | Uint8Array) => void): void
  onClose(fn: () => void): void
  /** Bytes queued but not yet written, for spotting a client that has fallen behind. */
  bufferedAmount(): number
}

export interface SocketServer {
  /** Stops accepting, closes the open connections and removes the socket file; a client that does not go in time is cut off. */
  close(): Promise<void>
}

/** Thrown when a socket path is taken: something answers on it, or a socket file is already there. */
export class SocketInUseError extends KurokoError {}

/** Thrown for a socket path the operating system cannot hold; the message states the length and the limit. */
export class SocketPathTooLongError extends KurokoError {}

// macOS holds a socket's path in 104 bytes, and one of them ends the string.
const MAX_SOCKET_PATH_BYTES = 103
const FOLDER_MODE = 0o700
const SOCKET_MODE = 0o600
const GOING_AWAY = 1001
// How long a client has to answer the close frame: ample for megabytes still queued to cross a local socket.
const CLOSE_GRACE_MS = 2_000

/**
 * Serves WebSocket connections on a Unix socket only its owner can reach: the folder is 0700 and the socket 0600.
 * Throws SocketInUseError when the path already holds a socket file, which `clearStaleSocket` removes if nobody serves it.
 */
export async function listenUnixSocket(
  socketPath: string,
  onConnection: (connection: SocketConnection) => void,
  clock: Clock
): Promise<SocketServer> {
  assertPathFits(socketPath)
  // The folder is closed to other users before the socket exists, so there is no moment when one of them could connect.
  const folder = path.dirname(socketPath)
  await fs.promises.mkdir(folder, { recursive: true, mode: FOLDER_MODE })
  await fs.promises.chmod(folder, FOLDER_MODE)
  const webSockets = new WebSocketServer({ noServer: true })
  const server = http.createServer()
  server.on("upgrade", (request, socket, head) => {
    webSockets.handleUpgrade(request, socket, head, (webSocket) => void contained(webSocket, () => onConnection(toConnection(webSocket))))
  })
  await listening(server, socketPath)
  try {
    // Synchronous and straight after listening, so the mode is set before any connection is accepted.
    fs.chmodSync(socketPath, SOCKET_MODE)
  } catch (err) {
    server.close()
    throw err
  }

  let closing: Promise<void> | null = null
  return {
    close() {
      closing ??= new Promise((resolve) => {
        // A client that never answers the close frame would hold this up for as long as it stayed, so it is cut off instead.
        const cancelCutOff = clock.setTimeout(() => {
          for (const webSocket of webSockets.clients) webSocket.terminate()
        }, CLOSE_GRACE_MS)
        server.close(() => {
          cancelCutOff()
          resolve()
        })
        server.closeAllConnections()
        // A close frame rather than a cut, so frames already queued for a client still reach it.
        for (const webSocket of webSockets.clients) webSocket.close(GOING_AWAY)
      })
      return closing
    }
  }
}

/**
 * Removes a socket file nobody serves, so the path can be listened on; throws SocketInUseError when something answers there.
 * Only the holder of the data folder's lock may call it: nothing else stops two callers removing each other's socket.
 */
export async function clearStaleSocket(socketPath: string): Promise<void> {
  assertPathFits(socketPath)
  if (await isAnswering(socketPath)) {
    throw new SocketInUseError(`something answers on ${socketPath}: a running core already owns this data folder`)
  }
  await fs.promises.rm(socketPath, { force: true })
}

/**
 * Connects to a socket served by `listenUnixSocket`; rejects with the system's error (ENOENT, ECONNREFUSED) when nothing listens,
 * and with SocketPathTooLongError for a path no socket can have.
 */
export function connectUnixSocket(socketPath: string): Promise<SocketConnection> {
  return new Promise((resolve, reject) => {
    assertPathFits(socketPath)
    // The address is a placeholder: the connection goes to the socket file, whatever characters its path holds.
    const webSocket = new WebSocket("ws://localhost", { createConnection: () => net.connect(socketPath) })
    const connection = toConnection(webSocket)
    webSocket.once("error", reject)
    webSocket.once("open", () => {
      webSocket.off("error", reject)
      // Frames that arrived with the handshake are held until the caller's code has run and attached its listeners.
      webSocket.pause()
      queueMicrotask(() => webSocket.resume())
      resolve(connection)
    })
  })
}

function assertPathFits(socketPath: string): void {
  const length = Buffer.byteLength(socketPath)
  if (length > MAX_SOCKET_PATH_BYTES) {
    throw new SocketPathTooLongError(`the socket path ${socketPath} is ${length} bytes long; the limit is ${MAX_SOCKET_PATH_BYTES}`)
  }
}

function toConnection(webSocket: WebSocket): SocketConnection {
  // A malformed frame ends the connection, which onClose reports; with no listener the error would be thrown instead.
  webSocket.on("error", () => {})
  return {
    send: (data) => webSocket.send(data),
    close: () => webSocket.close(),
    onMessage(fn) {
      onFrame(webSocket, fn)
    },
    onClose(fn) {
      webSocket.on("close", () => void contained(webSocket, fn))
    },
    bufferedAmount: () => webSocket.bufferedAmount
  }
}

/** Resolves once the server is bound to the path. Binding never replaces a file, so of two servers that try at once only one gets it. */
function listening(server: http.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const refuse = (err: Error): void => {
      const code = errorCode(err)
      // What binding reports when the path already holds a file; macOS gives the second when two binds race.
      const taken = code === "EADDRINUSE" || code === "EEXIST"
      reject(taken ? new SocketInUseError(`cannot listen on ${socketPath}: a socket file is already there`, { cause: err }) : err)
    }
    server.once("error", refuse)
    server.listen(socketPath, () => {
      server.off("error", refuse)
      resolve()
    })
  })
}

/** True when something accepts a connection on the path; false when the path is free or holds a socket nobody serves. */
function isAnswering(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.connect(socketPath)
    probe.once("connect", () => {
      probe.destroy()
      resolve(true)
    })
    probe.once("error", (err) => {
      const code = errorCode(err)
      if (code === "ECONNREFUSED" || code === "ENOENT") resolve(false)
      else reject(err)
    })
  })
}
