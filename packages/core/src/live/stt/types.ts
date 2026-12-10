import { KurokoError } from "../../platform/errors"

export const STT_PROVIDER_NAMES = ["assemblyai", "deepgram"] as const
export type SttProviderName = (typeof STT_PROVIDER_NAMES)[number]

/** One word with its time in milliseconds from the start of its stream. */
export interface SttWord {
  text: string
  startMs: number
  endMs: number
}

/** A stretch of speech as the provider heard it; times are milliseconds from the start of the stream. */
export interface SttSegment {
  text: string
  startMs: number
  endMs: number
  words: SttWord[]
}

export type SttFailure = "auth" | "rate_limited" | "unavailable" | "bad_request"

/** A stream that failed. Its message names the provider and the kind of failure, never the key or anything said. */
export class SttError extends KurokoError {
  constructor(
    readonly provider: SttProviderName,
    readonly failure: SttFailure,
    /** The WebSocket close code or HTTP status the provider gave, when it gave one. */
    readonly code?: number
  ) {
    super(`${provider} speech-to-text failed: ${failure}${code === undefined ? "" : ` (${code})`}`)
  }
}

/** What a stream tells its owner. A listener never throws. */
export interface SttListener {
  /** The words so far of speech that is still going on; each call replaces the last. */
  partial(segment: SttSegment): void
  /** A finished stretch of speech; its text will not change. */
  final(segment: SttSegment): void
  /** The speaker's turn ended, at this time on the stream's own clock. */
  turnEnd(atMs: number): void
  /** The stream is connected, and of the audio that waited for that it let so many samples go, the oldest: it never hears them. */
  dropped(samples: number): void
  /** The provider took the stream: the key and the request are good. Told at most once, before `closed`. */
  accepted?(): void
  /** The stream is over, exactly once: after finish or abort with no error, otherwise with why it failed. */
  closed(error?: SttError): void
}

/** One live transcription of one channel of audio. */
export interface SttStream {
  /** Sends 16 kHz mono 16-bit samples, in order. */
  send(samples: Int16Array): void
  /** Replaces the names and terms the provider should listen for. */
  updateKeyterms(terms: string[]): void
  /** Tells the provider no more audio is coming, waits for its last words, then closes. */
  finish(): Promise<void>
  /** Closes at once. */
  abort(): void
}

/** Opens streams at one speech-to-text provider. The session opens one stream per channel. */
export interface SttProvider {
  readonly name: SttProviderName
  /** How long the provider lets one stream live, when it has a limit; the session replaces a stream before then. */
  readonly maxStreamMs?: number
  open(options: { keyterms: string[]; listener: SttListener }): SttStream
}
