import { KurokoError } from "../platform/errors"
import { allowedHost, type AllowList } from "../platform/http"
import type { Logger } from "../platform/logger"
import { HandshakeRefusedError, type ClientSocket, type ConnectOptions, type WebSockets } from "../platform/websockets"

type Frame = string | Uint8Array
type SocketState = "connecting" | "open" | "closed"

const NO_STATUS = 1005
const ABNORMAL_CLOSURE = 1006

/**
 * A socket whose far end is the test: `open`, `refuse`, `deliver`, `peerClose` and `fail` play the peer, and `sent` is what
 * the code sent. The rest is the ClientSocket the code under test uses.
 */
export class ScriptedSocket implements ClientSocket {
  private current: SocketState = "connecting"
  private readonly outbox: Frame[] = []
  private readonly openListeners: Array<() => void> = []
  private readonly messageListeners: Array<(data: Frame) => void> = []
  private readonly closeListeners: Array<(code: number, reason: string) => void> = []
  private readonly errorListeners: Array<(err: Error) => void> = []

  constructor(
    readonly url: string,
    readonly options: ConnectOptions
  ) {}

  get state(): SocketState {
    return this.current
  }

  /** The frames the code under test sent while the socket was open, in order. */
  get sent(): readonly Frame[] {
    return this.outbox
  }

  /** Like a real socket: sending before the socket opens throws, and sending after it closed is dropped. */
  send(data: Frame): void {
    if (this.current === "connecting") throw new KurokoError(`the socket to ${this.host()} is not open yet`)
    if (this.current === "open") this.outbox.push(data)
  }

  /** The close listeners hear of it a microtask later: a real socket never calls back from inside `close`. */
  close(code?: number, reason?: string): void {
    if (this.current === "closed") return
    this.current = "closed"
    queueMicrotask(() => this.emitClose(code ?? NO_STATUS, reason ?? ""))
  }

  onOpen(fn: () => void): void {
    this.openListeners.push(fn)
  }

  onMessage(fn: (data: Frame) => void): void {
    this.messageListeners.push(fn)
  }

  onClose(fn: (code: number, reason: string) => void): void {
    this.closeListeners.push(fn)
  }

  onError(fn: (err: Error) => void): void {
    this.errorListeners.push(fn)
  }

  /** The peer accepts the connection. */
  open(): void {
    this.expect("connecting")
    this.current = "open"
    for (const fn of this.openListeners) fn()
  }

  /** The peer answers the handshake with an HTTP status instead of accepting: the code hears that, then an abnormal close. */
  refuse(status: number): void {
    this.expect("connecting")
    this.fail(new HandshakeRefusedError(status))
  }

  /** The peer sends a frame. */
  deliver(data: Frame): void {
    this.expect("open")
    for (const fn of this.messageListeners) fn(data)
  }

  /** The peer closes the connection. */
  peerClose(code = 1000, reason = ""): void {
    this.expect("connecting", "open")
    this.current = "closed"
    this.emitClose(code, reason)
  }

  /** The connection breaks: the code hears the error, then an abnormal close, as it would from a real socket. */
  fail(err: Error): void {
    this.expect("connecting", "open")
    this.current = "closed"
    for (const fn of this.errorListeners) fn(err)
    this.emitClose(ABNORMAL_CLOSURE, "")
  }

  private emitClose(code: number, reason: string): void {
    for (const fn of this.closeListeners) fn(code, reason)
  }

  private expect(...states: SocketState[]): void {
    if (!states.includes(this.current)) throw new KurokoError(`the socket to ${this.host()} is ${this.current}, so the peer cannot do this`)
  }

  private host(): string {
    return URL.parse(this.url)?.host ?? "an unreadable address"
  }
}

/**
 * Hands out scripted sockets instead of reaching the network, and keeps each one for the test to drive.
 * It refuses what the real seam refuses, by the same allow-list and into the same log, before it hands one out.
 */
export class ScriptedSockets implements WebSockets {
  private readonly opened: ScriptedSocket[] = []

  constructor(private readonly seams: { allowList: AllowList; logger: Logger }) {}

  connect(url: string, options: ConnectOptions = {}): ScriptedSocket {
    allowedHost(url, "wss", this.seams.allowList, this.seams.logger)
    const socket = new ScriptedSocket(url, options)
    this.opened.push(socket)
    return socket
  }

  /** Every socket the code under test was handed, oldest first. */
  get sockets(): readonly ScriptedSocket[] {
    return this.opened
  }

  /** The socket handed out most recently. */
  last(): ScriptedSocket {
    const socket = this.opened.at(-1)
    if (socket === undefined) throw new KurokoError("the code under test has not opened a socket")
    return socket
  }
}
