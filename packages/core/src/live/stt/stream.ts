import { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"
import type { ZodType } from "zod"
import type { Cancel, Clock } from "../../platform/clock"
import type { Logger } from "../../platform/logger"
import { HandshakeRefusedError, type WebSockets } from "../../platform/websockets"
import {
  SttError,
  type SttFailure,
  type SttListener,
  type SttProvider,
  type SttProviderName,
  type SttSegment,
  type SttStream
} from "./types"

/** What a cloud provider is built from: three seams and the user's own key. */
export interface CloudSttOptions {
  sockets: WebSockets
  clock: Clock
  logger: Logger
  apiKey: string
  /** An address to use in place of the provider's own, for a proxy or a test server; its host must be on the allow-list. */
  url?: string
}

/** What a stream lost on its way; counts only, for the log. */
export interface SttStreamCounts {
  /** Samples that waited for the connection longer than a stream keeps audio; the oldest went first. */
  droppedSamples: number
  /** Messages from the provider that were not among those the stream expects, and were skipped. */
  skippedMessages: number
}

/** A stream to a cloud provider, which can also say what it lost. */
export interface CloudSttStream extends SttStream {
  counts(): SttStreamCounts
}

/** A cloud provider, whose streams can say what they lost. */
export interface CloudSttProvider extends SttProvider {
  open(options: { keyterms: string[]; listener: SttListener }): CloudSttStream
}

/** What a stream gives its provider's side to work with. Times are milliseconds from the first audio the provider was sent. */
export interface Wire {
  /** Sends a control message as JSON text; dropped unless the connection is open and still taking audio. */
  say(message: object): void
  partial(segment: SttSegment): void
  final(segment: SttSegment): void
  turnEnd(atMs: number): void
  /** The provider has taken the stream: Deepgram as the connection opens, AssemblyAI at its Begin. */
  accepted(): void
  /** The provider has said its last word, after it was told that no more audio is coming. */
  finished(): void
  /** The provider has said that it is ending the stream, and why. */
  failed(failure: SttFailure, code: number): void
}

/** One provider's side of a stream: where it is, what it is sent, and what its messages and its closes mean. */
export interface Dialect<Message> {
  provider: SttProviderName
  url: string
  headers: Record<string, string>
  /** Samples in one audio message: the fewest and the most the provider asks for, and the fewest it takes at the very end. */
  audio: { least: number; most: number; leastAtEnd: number }
  /** The messages the stream expects of the provider; any other is counted and skipped. */
  schema: ZodType<Message>
  /** Tells the provider that no more audio is coming. */
  lastMessage: object
  /** What to send every so often while no audio flows, for a provider that closes a silent stream. */
  keepAlive?: { everyMs: number; message: object }
  /** The connection is open and nothing has been sent on it yet. */
  opened?(): void
  received(message: Message): void
  updateKeyterms(terms: string[]): void
  /** What a close the owner did not ask for says went wrong. */
  failureOf(code: number, reason: string): SttFailure
}

type Phase = "connecting" | "streaming" | "draining" | "ended"

const SCOPE = "stt"
const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
// What a provider that says nothing at all is given before its stream has failed: so much audio, sent over so much time.
const FIRST_ANSWER_MS = 5_000
// Audio sent before the connection is up waits at most this long.
const MOST_WAITING_SAMPLES = 5 * AUDIO_SAMPLE_RATE_HZ
// How long `finish` waits for the provider's last words.
const LAST_WORDS_WAIT_MS = 5_000
const NORMAL_CLOSURE = 1000
// The codes a socket reports when no close frame came: the provider gave none.
const NO_CLOSE_FRAME: ReadonlySet<number> = new Set([1005, 1006])
// An HTTP status in place of the handshake: the key or its account is refused, there are too many streams, or the request is wrong.
const REFUSALS: Readonly<Record<number, SttFailure>> = { 400: "bad_request", 401: "auth", 402: "auth", 403: "auth", 429: "rate_limited" }

/**
 * Opens one stream at a provider and runs its life: audio waits until the connection is up, is sent in messages of the
 * provider's size, and the listener hears `closed` exactly once. The listener is never called from inside a call to the stream.
 */
export function openStream<Message>(
  seams: { sockets: WebSockets; clock: Clock; logger: Logger },
  listener: SttListener,
  speak: (wire: Wire) => Dialect<Message>
): CloudSttStream {
  const backlog = createBacklog()
  const counts: SttStreamCounts = { droppedSamples: 0, skippedMessages: 0 }
  let phase: Phase = "connecting"
  let finishing = false
  let audioSent = false
  // Whether the provider has sent a message the stream expects, and how much audio it was sent since when.
  let answered = false
  let firstAudioAt: number | undefined
  let samplesSent = 0
  let refusal: number | undefined
  let taken = false
  let cancelWait: Cancel = () => {}
  let cancelKeepAlive: Cancel = () => {}
  let settle = (): void => {}
  const over = new Promise<void>((resolve) => {
    settle = resolve
  })
  // Audio is dropped only before any is sent, so the provider's clock starts that much later than the stream's own.
  const onOwnClock = (ms: number): number => Math.round(ms + counts.droppedSamples / SAMPLES_PER_MS)

  const wire: Wire = {
    say(message) {
      if (phase === "streaming") socket.send(JSON.stringify(message))
    },
    partial: (segment) => listener.partial(retimed(segment, onOwnClock)),
    final: (segment) => listener.final(retimed(segment, onOwnClock)),
    turnEnd(atMs) {
      // A turn's end follows its last line in one message, and the listener may have ended the stream at that line.
      if (phase !== "ended") listener.turnEnd(onOwnClock(atMs))
    },
    accepted() {
      if (taken || phase === "ended") return
      taken = true
      listener.accepted?.()
    },
    finished() {
      if (finishing) close()
    },
    failed(failure, code) {
      close(finishing ? undefined : new SttError(dialect.provider, failure, code))
    }
  }
  const dialect = speak(wire)
  const socket = seams.sockets.connect(dialect.url, { headers: dialect.headers })

  function sendAudio(samples: Int16Array): void {
    audioSent = true
    firstAudioAt ??= seams.clock.monotonic()
    samplesSent += samples.length
    // The providers take little-endian samples, which is how the Macs this runs on lay an Int16Array out.
    socket.send(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength))
  }

  function sendWhatIsDue(): void {
    const { least, most } = dialect.audio
    while (backlog.length >= most) sendAudio(backlog.take(most))
    if (backlog.length >= least) sendAudio(backlog.take(backlog.length))
  }

  /** Sends what audio is left, then the message that says no more is coming. */
  function sayNoMoreAudio(): void {
    cancelKeepAlive()
    if (backlog.length > 0) sendAudio(backlog.take(backlog.length, dialect.audio.leastAtEnd))
    socket.send(JSON.stringify(dialect.lastMessage))
    phase = "draining"
  }

  function keepAlive(everyMs: number, message: object): void {
    cancelKeepAlive = seams.clock.setTimeout(() => {
      if (!audioSent) socket.send(JSON.stringify(message))
      audioSent = false
      keepAlive(everyMs, message)
    }, everyMs)
  }

  /** Keeps the audio that waits for the connection within its bound: the oldest goes, and is counted. */
  function shed(): void {
    const excess = backlog.length - MOST_WAITING_SAMPLES
    if (excess <= 0) return
    backlog.take(excess)
    counts.droppedSamples += excess
  }

  /** Why a connection the owner did not close is gone: the handshake was refused, or the provider or the network closed it. */
  function lossOf(code: number, reason: string): SttError {
    if (refusal !== undefined) return new SttError(dialect.provider, REFUSALS[refusal] ?? "unavailable", refusal)
    return new SttError(dialect.provider, dialect.failureOf(code, reason), NO_CLOSE_FRAME.has(code) ? undefined : code)
  }

  /** Ends the stream without a word to the listener: nothing more is sent, heard or waited for. */
  function stop(): void {
    phase = "ended"
    cancelWait()
    cancelKeepAlive()
    socket.close(NORMAL_CLOSURE)
  }

  function tell(error?: SttError): void {
    // Told nowhere else: the audio that waited too long for the connection, and the messages the stream could not read.
    seams.logger.info(SCOPE, "stream_closed", { provider: dialect.provider, ...counts })
    listener.closed(error)
    settle()
  }

  function close(error?: SttError): void {
    if (phase === "ended") return
    stop()
    tell(error)
  }

  /** Ends the stream at once from inside a call to it; the listener hears of that once the call has returned. */
  function cutOff(error?: SttError): void {
    // A provider can bill a stream until it is told the stream is over, so it is told even now.
    if (phase === "streaming") socket.send(JSON.stringify(dialect.lastMessage))
    stop()
    queueMicrotask(() => tell(error))
  }

  /** Whether the provider was sent audio enough, for long enough, to have said something, and has said nothing it should. */
  function unanswered(): boolean {
    if (answered || firstAudioAt === undefined) return false
    return samplesSent >= FIRST_ANSWER_MS * SAMPLES_PER_MS && seams.clock.monotonic() - firstAudioAt >= FIRST_ANSWER_MS
  }

  socket.onOpen(() => {
    phase = "streaming"
    dialect.opened?.()
    if (dialect.keepAlive !== undefined) keepAlive(dialect.keepAlive.everyMs, dialect.keepAlive.message)
    sendWhatIsDue()
    if (finishing) sayNoMoreAudio()
    // Said now, when no audio waits any more and so no more can go: the owner hears of what was lost once, and how much.
    if (counts.droppedSamples > 0) listener.dropped(counts.droppedSamples)
  })
  socket.onMessage((data) => {
    // A provider can still be sending when the stream has closed its end.
    if (phase === "ended") return
    const message = dialect.schema.safeParse(typeof data === "string" ? parseJson(data) : undefined)
    if (!message.success) {
      counts.skippedMessages += 1
      return
    }
    answered = true
    dialect.received(message.data)
  })
  socket.onError((err) => {
    if (err instanceof HandshakeRefusedError) refusal = err.status
  })
  // Whatever closes a stream that was asked to finish, it finished.
  socket.onClose((code, reason) => close(finishing ? undefined : lossOf(code, reason)))

  return {
    send(samples) {
      if (finishing || phase === "ended") return
      backlog.push(samples)
      if (phase !== "streaming") {
        shed()
        return
      }
      sendWhatIsDue()
      // A provider that takes the audio and says nothing would be sent a whole meeting for nothing: its stream has failed.
      if (unanswered()) cutOff(new SttError(dialect.provider, "unavailable"))
    },
    updateKeyterms: (terms) => dialect.updateKeyterms(terms),
    finish() {
      if (!finishing && phase !== "ended") {
        finishing = true
        cancelWait = seams.clock.setTimeout(() => close(), LAST_WORDS_WAIT_MS)
        if (phase === "streaming") sayNoMoreAudio()
      }
      return over
    },
    abort() {
      if (phase !== "ended") cutOff()
    },
    counts: () => ({ ...counts })
  }
}

/** Audio waiting to be sent, oldest first, in copies of its own that no caller can change. */
function createBacklog() {
  const pieces: Int16Array[] = []
  let length = 0
  return {
    get length(): number {
      return length
    },
    push(samples: Int16Array): void {
      pieces.push(samples.slice())
      length += samples.length
    },
    /** Removes the oldest `count` samples and returns them as one stretch, followed by silence up to `least` samples. */
    take(count: number, least = 0): Int16Array {
      const taken = new Int16Array(Math.max(count, least))
      let filled = 0
      for (let oldest = pieces[0]; oldest !== undefined && filled < count; oldest = pieces[0]) {
        const part = oldest.subarray(0, count - filled)
        taken.set(part, filled)
        filled += part.length
        if (part.length === oldest.length) pieces.shift()
        else pieces[0] = oldest.subarray(part.length)
      }
      length -= filled
      return taken
    }
  }
}

function retimed(segment: SttSegment, at: (ms: number) => number): SttSegment {
  const words = segment.words.map((word) => ({ text: word.text, startMs: at(word.startMs), endMs: at(word.endMs) }))
  return { text: segment.text, startMs: at(segment.startMs), endMs: at(segment.endMs), words }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // Text that is not JSON is a message like any other the stream does not expect: its schema refuses what this returns.
    return undefined
  }
}
