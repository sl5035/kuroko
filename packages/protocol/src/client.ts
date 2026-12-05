import type * as z from "zod"
import { type AudioFrame, encodeAudioFrame } from "./audio"
import { describeIssues, RpcError } from "./errors"
import { type EventName, type EventParams, EVENTS, isEventName } from "./events"
import {
  buildRequest,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcSuccessResponse,
  parseMessage
} from "./jsonrpc"
import { type MethodName, type MethodParams, type MethodResult, METHODS } from "./methods"

/** A connection that carries whole messages: text for JSON-RPC, bytes for audio. */
export interface Transport {
  /** Must not throw: what is sent once the connection has gone is dropped. */
  send(data: string | Uint8Array): void
  close(): void
  onMessage(fn: (data: string | Uint8Array) => void): void
  /** Runs `fn` once the connection has closed, whichever side closed it. */
  onClose(fn: () => void): void
}

/** The typed way to talk to the core over any connection. */
export interface Client {
  /** Rejects with an RpcError: the core's own, or `invalid_params`, `internal`, `cancelled` or `unavailable` raised on this side. */
  call<M extends MethodName>(method: M, params: MethodParams<M>, options?: { signal?: AbortSignal }): Promise<MethodResult<M>>
  /**
   * Listens on this side only and returns a function that stops it; the core sends an event only after `subscribe`.
   * A listener that throws stops nobody else hearing the event: its error is thrown again outside the connection.
   */
  on<E extends EventName>(event: E, fn: (params: EventParams<E>) => void): () => void
  /** Asks the core to send these events to this connection. */
  subscribe(topics: EventName[]): Promise<void>
  /** Throws RpcError `invalid_params` for a frame that cannot be encoded; a frame sent after the close is dropped. */
  sendAudio(frame: AudioFrame): void
  /** Hears of what arrived but could not be delivered: an unreadable message, an unmatched response, a bad event. */
  onProtocolError(fn: (err: RpcError) => void): void
  /** Ends this side at once, rejecting pending calls with `unavailable`, and closes the connection. */
  close(): void
  /** Resolves once the connection has closed, whichever side closed it. */
  readonly closed: Promise<void>
}

interface PendingCall {
  method: MethodName
  succeed(result: unknown): void
  fail(error: RpcError): void
}

type Listener<E extends EventName> = (params: EventParams<E>) => void

// Typed by name, so the compiler ties each schema and each listener to the types of its own method or event.
const METHOD_SCHEMAS: { [M in MethodName]: { params: z.ZodType; result: z.ZodType<MethodResult<M>> } } = METHODS
const EVENT_SCHEMAS: { [E in EventName]: { params: z.ZodType<EventParams<E>> } } = EVENTS
type ListenerSets<K extends EventName> = { [E in K]?: Set<Listener<E>> }

function listenersFor<E extends EventName>(sets: ListenerSets<E>, event: E): Set<Listener<E>> {
  return (sets[event] ??= new Set())
}

// What a listener throws is thrown again once the message is dealt with: here it would silence the listeners after it
// and unwind into the connection, which may not survive an exception in the middle of a frame.
function notify<T>(listeners: Iterable<(value: T) => void>, value: T): void {
  for (const listener of listeners) {
    try {
      listener(value)
    } catch (err) {
      queueMicrotask(() => {
        throw err
      })
    }
  }
}

/** Takes over a connection that is already open: from here on the client hears its messages and its close. */
export function createClient(transport: Transport): Client {
  const pending = new Map<JsonRpcId, PendingCall>()
  const cancelled = new Set<JsonRpcId>()
  const listeners: ListenerSets<EventName> = {}
  const protocolErrorListeners: ((err: RpcError) => void)[] = []
  let nextId = 1
  let isClosed = false

  function report(error: RpcError): void {
    notify(protocolErrorListeners, error)
  }

  // Ends this side at once rather than when the connection reports its close, which a slow peer can delay.
  function markClosed(): void {
    if (isClosed) return
    isClosed = true
    for (const [id, call] of pending) {
      call.fail(new RpcError("unavailable", `connection closed before ${call.method} call ${id} got a response`))
    }
    pending.clear()
  }

  // A cancelled call still gets its response once, so that one is dropped quietly; any other unmatched response is a fault.
  function takePending(id: JsonRpcId): PendingCall | undefined {
    const call = pending.get(id)
    pending.delete(id)
    if (call === undefined && !cancelled.delete(id)) {
      const shown = typeof id === "number" ? id : `a string of ${id.length} characters`
      report(new RpcError("invalid_request", `response id = ${shown} matches no pending call`))
    }
    return call
  }

  function receiveError(response: JsonRpcErrorResponse): void {
    const error = RpcError.fromObject(response.error)
    // Without an id the core could not read something this client sent, so no call is waiting for the answer.
    if (response.id === null) report(error)
    else takePending(response.id)?.fail(error)
  }

  function receiveResult(response: JsonRpcSuccessResponse): void {
    takePending(response.id)?.succeed(response.result)
  }

  function deliver<E extends EventName>(event: E, params: unknown): void {
    const parsed = EVENT_SCHEMAS[event].params.safeParse(params)
    if (!parsed.success) {
      report(new RpcError("invalid_params", `${event} event params are invalid: ${describeIssues(parsed.error)}`))
      return
    }
    notify(listeners[event] ?? [], parsed.data)
  }

  function receiveNotification(notification: JsonRpcNotification): void {
    if (isEventName(notification.method)) deliver(notification.method, notification.params)
    else report(new RpcError("method_not_found", "notification names an event that is not in the event table"))
  }

  function route(message: JsonRpcMessage): void {
    if (!("method" in message)) {
      if ("error" in message) receiveError(message)
      else receiveResult(message)
    } else if ("id" in message) {
      report(new RpcError("method_not_found", "received a request, but a client serves no methods"))
    } else {
      receiveNotification(message)
    }
  }

  function receive(data: string | Uint8Array): void {
    if (isClosed) return
    if (typeof data !== "string") {
      report(new RpcError("invalid_request", `received a binary message of ${data.byteLength} bytes, but the core sends text only`))
      return
    }
    let message: JsonRpcMessage
    try {
      message = parseMessage(data)
    } catch (err) {
      if (!(err instanceof RpcError)) throw err
      report(err)
      return
    }
    route(message)
  }

  async function call<M extends MethodName>(
    method: M,
    params: MethodParams<M>,
    options: { signal?: AbortSignal } = {}
  ): Promise<MethodResult<M>> {
    if (isClosed) throw new RpcError("unavailable", `${method} was not sent: the connection is closed`)
    const schemas = METHOD_SCHEMAS[method]
    const checked = schemas.params.safeParse(params)
    if (!checked.success) throw new RpcError("invalid_params", `${method} params are invalid: ${describeIssues(checked.error)}`)
    const { signal } = options
    if (signal?.aborted) throw new RpcError("cancelled", `${method} was cancelled before it was sent`)
    const id = nextId++
    return new Promise<MethodResult<M>>((resolve, reject) => {
      const cancel = (): void => {
        pending.delete(id)
        cancelled.add(id)
        reject(new RpcError("cancelled", `${method} call ${id} was cancelled`))
      }
      const stopWatchingSignal = (): void => signal?.removeEventListener("abort", cancel)
      pending.set(id, {
        method,
        succeed(result) {
          stopWatchingSignal()
          const parsed = schemas.result.safeParse(result)
          if (parsed.success) resolve(parsed.data)
          else reject(new RpcError("internal", `${method} result is invalid: ${describeIssues(parsed.error)}`))
        },
        fail(error) {
          stopWatchingSignal()
          reject(error)
        }
      })
      signal?.addEventListener("abort", cancel, { once: true })
      transport.send(JSON.stringify(buildRequest(id, method, checked.data)))
    })
  }

  function on<E extends EventName>(event: E, fn: Listener<E>): () => void {
    const registered = listenersFor(listeners, event)
    // A wrapper of its own keeps each registration separate, even when one function is registered twice.
    const listener: Listener<E> = (params) => fn(params)
    registered.add(listener)
    return () => {
      registered.delete(listener)
    }
  }

  async function subscribe(topics: EventName[]): Promise<void> {
    await call("events.subscribe", { topics })
  }

  function sendAudio(frame: AudioFrame): void {
    const bytes = encodeAudioFrame(frame)
    if (!isClosed) transport.send(bytes)
  }

  function onProtocolError(fn: (err: RpcError) => void): void {
    protocolErrorListeners.push(fn)
  }

  function close(): void {
    if (isClosed) return
    markClosed()
    transport.close()
  }

  transport.onMessage(receive)
  const closed = new Promise<void>((resolve) => {
    transport.onClose(() => {
      markClosed()
      resolve()
    })
  })

  return { call, on, subscribe, sendAudio, onProtocolError, close, closed }
}
