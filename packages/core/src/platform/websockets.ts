import { type RawData, WebSocket } from "ws"
import { allowedHost, type AllowList } from "./http"
import { errorFields, type Logger } from "./logger"

/**
 * An outbound WebSocket connection, as much of it as the core uses.
 * A listener that throws ends the connection, as `onClose` reports, and its error is thrown again outside the socket.
 */
export interface ClientSocket {
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  onOpen(fn: () => void): void
  onMessage(fn: (data: string | Uint8Array) => void): void
  onClose(fn: (code: number, reason: string) => void): void
  onError(fn: (err: Error) => void): void
}

export interface ConnectOptions {
  headers?: Record<string, string>
  protocols?: string[]
}

/** The only way the core opens an outbound WebSocket; it refuses hosts off the allow-list. */
export interface WebSockets {
  connect(url: string, options?: ConnectOptions): ClientSocket
}

/** Turns a frame from the ws library into what the seams hand out: text as a string, binary as bytes of its own. */
export function decodeFrame(data: RawData, isBinary: boolean): string | Uint8Array {
  const buffer = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data
  // Copied because the library's buffer is a window into a larger one, at an offset that can be odd.
  return isBinary ? new Uint8Array(buffer) : buffer.toString("utf8")
}

/**
 * Runs a callback the ws library called for a socket, and says whether it returned. If it throws, the socket is cut off and
 * the error thrown again outside the library, where it would leave the socket deaf, unserved or never reported as closed.
 */
export function contained(socket: WebSocket, callback: () => void): boolean {
  try {
    callback()
    return true
  } catch (err) {
    socket.terminate()
    queueMicrotask(() => {
      throw err
    })
    return false
  }
}

/** Hands each frame a socket receives to `fn`, until `fn` throws: that ends the connection, as `contained` describes. */
export function onFrame(socket: WebSocket, fn: (data: string | Uint8Array) => void): void {
  let failed = false
  socket.on("message", (data, isBinary) => {
    // Frames that arrived together with the one that failed are still handed over by the library, and are dropped here.
    if (!failed) failed = !contained(socket, () => fn(decodeFrame(data, isBinary)))
  })
}

/** The real WebSocket seam, under the same rules as HTTP: wss, or ws to an allowed loopback host and port. */
export function createWebSockets(options: { allowList: AllowList; logger: Logger }): WebSockets {
  const { allowList, logger } = options
  return {
    connect(url, connectOptions = {}) {
      const host = allowedHost(url, "wss", allowList, logger)
      // A redirect could lead off the allow-list, so one is never followed: the handshake fails instead.
      const socket = new WebSocket(url, connectOptions.protocols, { headers: connectOptions.headers, followRedirects: false })
      // An error with no listener would be thrown and take the core down, so this one is always attached.
      socket.on("error", (err) => logger.warn("ws", "error", { host, ...errorFields(err) }))
      return {
        send: (data) => socket.send(data),
        close: (code, reason) => socket.close(code, reason),
        onOpen(fn) {
          socket.on("open", () => void contained(socket, fn))
        },
        onMessage(fn) {
          onFrame(socket, fn)
        },
        onClose(fn) {
          socket.on("close", (code, reason) => void contained(socket, () => fn(code, reason.toString("utf8"))))
        },
        onError(fn) {
          socket.on("error", (err) => void contained(socket, () => fn(err)))
        }
      }
    }
  }
}
