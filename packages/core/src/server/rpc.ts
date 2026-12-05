import {
  type AudioFrame,
  buildErrorResponse,
  buildNotification,
  buildSuccessResponse,
  decodeAudioFrame,
  describeIssues,
  type EventName,
  type EventParams,
  EVENTS,
  isMethodName,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type MethodName,
  type MethodResult,
  METHODS,
  parseMessage,
  RpcError
} from "@kuroko/protocol"
import type * as z from "zod"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { errorFields, type Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import type { SocketConnection } from "../platform/unixSocket"

/** What a handler is told about the call it serves. */
export interface CallContext {
  connectionId: string
  /** Aborts when the connection closes. */
  signal: AbortSignal
  /** Runs `fn` once the handler has succeeded and its response is on its way: for work that would cut the response off, or should follow it. */
  afterResponse(fn: () => void): void
  /** Sends an event to every connection subscribed to it, as the server's own `publish` does. */
  publish: RpcServer["publish"]
}

type ParsedParams<M extends MethodName> = z.output<(typeof METHODS)[M]["params"]>

/** One handler for every method in the protocol's table: a method without one does not compile. */
export type Handlers = {
  [M in MethodName]: (params: ParsedParams<M>, context: CallContext) => MethodResult<M> | Promise<MethodResult<M>>
}

/** The handlers a caller supplies; the server answers the two subscription methods itself, from what it knows of each connection. */
export type ServiceHandlers = Omit<Handlers, "events.subscribe" | "events.unsubscribe">

export interface RpcServerOptions {
  handlers: ServiceHandlers
  /** Whether the methods the protocol marks as development ones are served; when omitted they are not. */
  devMethods?: boolean
  logger: Logger
  /** With `random`, names each connection. */
  clock: Clock
  random: Random
  /** Receives each audio frame a connection sends once it has completed `hello`. */
  onAudio?(connectionId: string, frame: AudioFrame): void
}

export interface RpcServer {
  /** Serves a connection until it closes. */
  accept(connection: SocketConnection): void
  /** Sends an event to every connection subscribed to it; throws if the params do not match the event's schema. */
  publish<E extends EventName>(event: E, params: EventParams<E>): void
  connectionCount(): number
  /** Closes every connection at once: a call still running there is never answered. */
  closeAll(): void
}

interface Connection {
  id: string
  socket: SocketConnection
  /** Whether `hello` has succeeded; until then every other method is refused and audio is dropped. */
  greeted: boolean
  topics: Set<EventName>
  closing: AbortController
  droppedAudioFrames: number
}

const HANDSHAKE_METHOD = "hello"

// Typed by name, so the compiler ties each schema to the params and result of its own method or event.
const METHOD_SCHEMAS: { [M in MethodName]: { params: z.ZodType<ParsedParams<M>>; result: z.ZodType<MethodResult<M>> } } = METHODS
const EVENT_SCHEMAS: { [E in EventName]: { params: z.ZodType<EventParams<E>> } } = EVENTS

/** Speaks JSON-RPC with every connection it is handed; a client waits for `hello` to be answered before it calls anything else. */
export function createRpcServer(options: RpcServerOptions): RpcServer {
  const { devMethods = false, logger, clock, random, onAudio } = options
  const connections = new Map<string, Connection>()

  function topicsOf(connectionId: string): Set<EventName> {
    const connection = connections.get(connectionId)
    if (connection === undefined) throw new RpcError("unavailable", "the connection closed before its subscriptions could change")
    return connection.topics
  }

  const handlers: Handlers = {
    ...options.handlers,
    "events.subscribe"({ topics }, { connectionId }) {
      const subscribed = topicsOf(connectionId)
      for (const topic of topics) subscribed.add(topic)
      return { topics: [...subscribed] }
    },
    "events.unsubscribe"({ topics }, { connectionId }) {
      const subscribed = topicsOf(connectionId)
      for (const topic of topics) subscribed.delete(topic)
      return { topics: [...subscribed] }
    }
  }

  function send(connection: Connection, message: object): void {
    if (connections.has(connection.id)) connection.socket.send(JSON.stringify(message))
  }

  function publish<E extends EventName>(event: E, params: EventParams<E>): void {
    const parsed = EVENT_SCHEMAS[event].params.safeParse(params)
    if (!parsed.success) throw new KurokoError(`${event} event params do not match their schema: ${describeIssues(parsed.error)}`)
    const notification = buildNotification(event, parsed.data)
    for (const connection of connections.values()) {
      if (connection.topics.has(event)) send(connection, notification)
    }
  }

  async function invoke<M extends MethodName>(connection: Connection, method: M, params: unknown, context: CallContext) {
    const schemas = METHOD_SCHEMAS[method]
    const parsed = schemas.params.safeParse(params)
    if (!parsed.success) {
      // Paths and issue kinds only: the values that failed are the client's content.
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.map(pathKey), code: issue.code }))
      throw new RpcError("invalid_params", `${method} params are invalid: ${describeIssues(parsed.error)}`, { details: { issues } })
    }
    const result = schemas.result.safeParse(await handlers[method](parsed.data, context))
    if (!result.success) {
      logger.error("rpc", "result_invalid", { connectionId: connection.id, method, issues: describeIssues(result.error) })
      throw new RpcError("internal", `${method} produced a result that does not match its schema`)
    }
    return result.data
  }

  /** Runs one call to its result, or throws the RpcError to answer it with. */
  async function run(connection: Connection, method: string, params: unknown, context: CallContext): Promise<unknown> {
    if (method !== HANDSHAKE_METHOD && !connection.greeted) {
      throw new RpcError("invalid_request", `${HANDSHAKE_METHOD} must succeed on a connection before it calls any other method`)
    }
    // The name is the client's text, so the message does not repeat it. A development method that is off is no method at all.
    if (!isMethodName(method) || (METHODS[method].dev && !devMethods)) {
      throw new RpcError("method_not_found", "the request names a method that is not in the method table")
    }
    try {
      const result = await invoke(connection, method, params, context)
      if (method === HANDSHAKE_METHOD) connection.greeted = true
      return result
    } catch (err) {
      if (err instanceof RpcError) throw err
      logger.error("rpc", "handler_failed", { connectionId: connection.id, method, ...errorFields(err) })
      throw new RpcError("internal", `${method} failed inside the core`)
    }
  }

  /** Serves a request and answers it, or a notification, which is never answered. */
  async function serve(connection: Connection, message: JsonRpcRequest | JsonRpcNotification): Promise<void> {
    const deferred: (() => void)[] = []
    const context: CallContext = {
      connectionId: connection.id,
      signal: connection.closing.signal,
      afterResponse: (fn) => void deferred.push(fn),
      publish
    }
    let result: unknown
    let failure: RpcError | undefined
    try {
      result = await run(connection, message.method, message.params, context)
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      failure = err
    }
    if ("id" in message) {
      send(connection, failure === undefined ? buildSuccessResponse(message.id, result) : buildErrorResponse(message.id, failure))
    }
    if (failure === undefined) for (const fn of deferred) fn()
  }

  async function receiveText(connection: Connection, text: string): Promise<void> {
    let message: JsonRpcMessage
    try {
      message = parseMessage(text)
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      send(connection, buildErrorResponse(null, err))
      return
    }
    if ("method" in message) await serve(connection, message)
    else send(connection, buildErrorResponse(null, new RpcError("invalid_request", "received a response, but the core sends no requests")))
  }

  function receiveAudio(connection: Connection, bytes: Uint8Array): void {
    const frame = connection.greeted ? readAudioFrame(bytes) : undefined
    if (frame === undefined) {
      connection.droppedAudioFrames += 1
      logger.warn("rpc", "audio_frame_dropped", { connectionId: connection.id, dropped: connection.droppedAudioFrames })
      return
    }
    onAudio?.(connection.id, frame)
  }

  async function receive(connection: Connection, data: string | Uint8Array): Promise<void> {
    if (!connections.has(connection.id)) return
    if (typeof data === "string") await receiveText(connection, data)
    else receiveAudio(connection, data)
  }

  function forget(connection: Connection): void {
    if (!connections.delete(connection.id)) return
    connection.closing.abort()
    logger.info("rpc", "connection_closed", { connectionId: connection.id, connections: connections.size })
  }

  return {
    accept(socket) {
      const connection: Connection = {
        id: newId(clock, random),
        socket,
        greeted: false,
        topics: new Set(),
        closing: new AbortController(),
        droppedAudioFrames: 0
      }
      connections.set(connection.id, connection)
      logger.info("rpc", "connection_opened", { connectionId: connection.id, connections: connections.size })
      socket.onMessage((data) => {
        // The isolation boundary: whatever a frame provokes is logged by name, so nothing a client sends takes the core down.
        void receive(connection, data).catch((err: unknown) => {
          logger.error("rpc", "frame_failed", { connectionId: connection.id, ...errorFields(err) })
        })
      })
      socket.onClose(() => forget(connection))
    },
    publish,
    connectionCount: () => connections.size,
    closeAll() {
      for (const connection of [...connections.values()]) {
        forget(connection)
        connection.socket.close()
      }
    }
  }
}

function pathKey(key: PropertyKey): string | number {
  return typeof key === "symbol" ? String(key) : key
}

function readAudioFrame(bytes: Uint8Array): AudioFrame | undefined {
  try {
    return decodeAudioFrame(bytes)
  } catch (err) {
    // The reason quotes values read from the frame, so it is dropped: an unreadable frame is only counted.
    if (err instanceof RpcError) return undefined
    throw err
  }
}
