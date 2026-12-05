import { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"
import {
  SttError,
  type SttFailure,
  type SttListener,
  type SttProvider,
  type SttProviderName,
  type SttSegment,
  type SttStream,
  type SttWord
} from "../live/stt/types"
import { KurokoError } from "../platform/errors"

/** One line a scripted stream hears. Its words are spread evenly over its samples, counted from the first the stream is sent. */
export interface ScriptedLine {
  fromSample: number
  /** The sample after the line's last: the line is final once this many have been sent. */
  toSample: number
  text: string
  /** Whether the speaker's turn ends with the line. */
  turnEnd?: boolean
}

export interface ScriptedSttOptions {
  /** The provider the double passes for; AssemblyAI when omitted. */
  name?: SttProviderName
  /** How long it says one of its streams may live; no limit when omitted. */
  maxStreamMs?: number
  /** What each stream hears, in the order the streams are opened, since a stream is not told its channel; then nothing. */
  scripts?: ScriptedLine[][]
  /** Whether a stream that is asked to finish stays open until the test closes it; when omitted it closes by itself. */
  holdFinish?: boolean
}

type StreamState = "open" | "finished" | "aborted" | "failed"

interface Line {
  words: SttWord[]
  /** The sample after each word's last. */
  ends: number[]
  turnEnd: boolean
}

const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000

/**
 * A stream that hears what the test scripted in step with the audio it is sent, and says at once what the test has it say of
 * that audio. Like a real stream it never calls its listener from inside a call the code under test makes.
 */
export class ScriptedSttStream implements SttStream {
  private current: StreamState = "open"
  private over = false
  private terms: string[]
  private readonly pieces: Int16Array[] = []
  private sent = 0
  /** How many words of the line under way the listener has been given. */
  private said = 0
  private settle = (): void => {}
  private readonly ended = new Promise<void>((resolve) => {
    this.settle = resolve
  })

  constructor(
    private readonly provider: SttProviderName,
    /** The lines not played to the end yet. */
    private readonly lines: Line[],
    keyterms: string[],
    private readonly listener: SttListener,
    private readonly holdsFinish: boolean
  ) {
    this.terms = [...keyterms]
  }

  /** Open, or how the stream was ended. */
  get state(): StreamState {
    return this.current
  }

  /** Every sample the code under test sent, in order: what a test checks to see that nothing was lost or repeated. */
  get samples(): Int16Array {
    const all = new Int16Array(this.sent)
    let at = 0
    for (const piece of this.pieces) {
      all.set(piece, at)
      at += piece.length
    }
    return all
  }

  /** The key terms now in effect: those the stream was opened with, or the last ones they were replaced by. */
  get keyterms(): readonly string[] {
    return this.terms
  }

  send(samples: Int16Array): void {
    if (this.current !== "open") return
    this.pieces.push(samples.slice())
    this.sent += samples.length
    const calls = this.due()
    if (calls.length > 0) queueMicrotask(() => this.make(calls))
  }

  updateKeyterms(terms: string[]): void {
    if (this.current === "open") this.terms = [...terms]
  }

  finish(): Promise<void> {
    if (this.current === "open") {
      this.current = "finished"
      if (!this.holdsFinish) {
        queueMicrotask(() => {
          if (this.finishing()) this.close()
        })
      }
    }
    return this.ended
  }

  abort(): void {
    if (this.over || this.current === "aborted") return
    this.current = "aborted"
    queueMicrotask(() => this.end())
  }

  /**
   * The provider closes the stream, at once. One that was asked to finish says its last words and hears closed with no
   * error; an open one fails as unavailable, as it does when its connection drops.
   */
  close(): void {
    if (this.current === "open") {
      this.fail()
      return
    }
    this.refuseUnlessFinishing("close")
    // The words heard of a line that the audio stopped in the middle of are the stream's last words.
    const underWay = this.lines[0]
    if (underWay !== undefined && this.said > 0) this.listener.final(segmentOf(underWay.words.slice(0, this.said)))
    this.end()
  }

  /** The provider ends the stream with an error, at once; one that was asked to finish hears closed with none, as a real one does. */
  fail(failure: SttFailure = "unavailable", code?: number): void {
    if (this.current === "open") {
      this.current = "failed"
      this.end(new SttError(this.provider, failure, code))
      return
    }
    this.refuseUnlessFinishing("fail")
    this.end()
  }

  /**
   * The provider says words that are still in progress, at once. Each word's time is its even share of the span, unless
   * `words` gives the times: an empty list is a provider that gives none.
   */
  partial(text: string, startMs: number, endMs: number, words?: SttWord[]): void {
    this.listener.partial(this.heard("say words", text, startMs, endMs, words))
  }

  /** The provider says a finished line, at once, with its words timed as `partial` times them. */
  final(text: string, startMs: number, endMs: number, words?: SttWord[]): void {
    this.listener.final(this.heard("say a line", text, startMs, endMs, words))
  }

  /** The provider says that the speaker's turn ended, at once. */
  turnEnd(atMs: number): void {
    this.refuseUnlessHeard("end a turn", atMs, atMs)
    this.listener.turnEnd(atMs)
  }

  /** The stream says that its connection is up, and that it let go of the oldest so many samples it was sent while it waited. */
  dropped(samples: number): void {
    this.refuseUnlessHeard("let go of audio", 0, samples / SAMPLES_PER_MS)
    this.listener.dropped(samples)
  }

  /** The calls the audio sent so far has earned and has not had yet, in order. */
  private due(): Array<() => void> {
    const calls: Array<() => void> = []
    for (let line = this.lines[0]; line !== undefined; line = this.lines[0]) {
      const passed = line.ends.filter((end) => end <= this.sent).length
      if (passed < line.words.length) {
        if (passed > this.said) {
          const soFar = segmentOf(line.words.slice(0, passed))
          calls.push(() => this.listener.partial(soFar))
        }
        this.said = passed
        break
      }
      const whole = segmentOf(line.words)
      calls.push(() => this.listener.final(whole))
      if (line.turnEnd) calls.push(() => this.listener.turnEnd(whole.endMs))
      this.lines.shift()
    }
    return calls
  }

  /** Whether the stream was asked to finish and has not closed yet. */
  private finishing(): boolean {
    return this.current === "finished" && !this.over
  }

  private refuseUnlessFinishing(act: string): void {
    if (!this.finishing()) throw new KurokoError(`the stream is ${this.current}, so the provider cannot ${act} it`)
  }

  /** A span of the stream's own clock as a segment, or throws for one the stream cannot have heard. */
  private heard(act: string, text: string, startMs: number, endMs: number, words = timed(text, startMs, endMs)): SttSegment {
    this.refuseUnlessHeard(act, startMs, Math.max(endMs, ...words.map((word) => word.endMs)))
    return { text, startMs, endMs, words }
  }

  /** Throws unless the stream is still heard from, and was sent the audio from one moment of its own clock to another. */
  private refuseUnlessHeard(act: string, fromMs: number, toMs: number): void {
    if (this.current !== "open" && !this.finishing()) {
      throw new KurokoError(`the stream is ${this.current}, so the provider cannot ${act} on it`)
    }
    const sentMs = this.sent / SAMPLES_PER_MS
    if (!(fromMs >= 0 && fromMs <= toMs && toMs <= sentMs)) {
      const span = fromMs === toMs ? `at ${toMs} ms` : `from ${fromMs} to ${toMs} ms`
      throw new KurokoError(`the stream was sent ${sentMs} ms of audio, so the provider cannot ${act} ${span}`)
    }
  }

  private make(calls: Array<() => void>): void {
    for (const call of calls) {
      if (!this.over && this.current !== "aborted") call()
    }
  }

  private end(error?: SttError): void {
    this.over = true
    this.listener.closed(error)
    this.settle()
  }
}

/**
 * A speech-to-text provider for tests of everything above the adapters: its streams hear what the test scripted, keep what
 * they were sent, and close or fail when the test says so.
 */
export class ScriptedStt implements SttProvider {
  readonly name: SttProviderName
  readonly maxStreamMs?: number
  private readonly scripts: Line[][]
  private readonly holdFinish: boolean
  private readonly opened: ScriptedSttStream[] = []
  private refusal: Error | null = null

  constructor(options: ScriptedSttOptions = {}) {
    this.name = options.name ?? "assemblyai"
    this.maxStreamMs = options.maxStreamMs
    this.scripts = (options.scripts ?? []).map(linesOf)
    this.holdFinish = options.holdFinish ?? false
  }

  open({ keyterms, listener }: { keyterms: string[]; listener: SttListener }): ScriptedSttStream {
    if (this.refusal !== null) throw this.refusal
    const stream = new ScriptedSttStream(this.name, this.scripts[this.opened.length] ?? [], keyterms, listener, this.holdFinish)
    this.opened.push(stream)
    return stream
  }

  /** Every stream the code under test opened, oldest first. */
  get streams(): readonly ScriptedSttStream[] {
    return this.opened
  }

  /** The stream opened most recently. */
  last(): ScriptedSttStream {
    const stream = this.opened.at(-1)
    if (stream === undefined) throw new KurokoError("the code under test has not opened a stream")
    return stream
  }

  /** The stream with this number, counted from 0 in the order the streams were opened. */
  stream(index: number): ScriptedSttStream {
    const stream = this.opened[index]
    if (stream === undefined) {
      throw new KurokoError(`the code under test has opened ${this.opened.length} streams, so there is no stream ${index}`)
    }
    return stream
  }

  /** Has `open` throw the error from now on, as a provider's client does that cannot make its request; null has it open streams again. */
  refuseWith(error: Error | null): void {
    this.refusal = error
  }
}

/** Times each word of a script's lines, or throws for a script that no audio could play. */
function linesOf(script: ScriptedLine[]): Line[] {
  let heardUntil = 0
  return script.map(({ fromSample, toSample, text, turnEnd = false }, index) => {
    const spoken = text.split(/\s+/).filter((word) => word !== "")
    if (fromSample < heardUntil || toSample <= fromSample || spoken.length === 0) {
      const samples = `samples [${fromSample}, ${toSample})`
      throw new KurokoError(`scripted line ${index} cannot be played: ${samples} must follow the line before it and hold a word`)
    }
    heardUntil = toSample
    const edge = (word: number): number => fromSample + Math.floor((word * (toSample - fromSample)) / spoken.length)
    const ms = (sample: number): number => Math.round(sample / SAMPLES_PER_MS)
    return {
      words: spoken.map((word, at) => ({ text: word, startMs: ms(edge(at)), endMs: ms(edge(at + 1)) })),
      ends: spoken.map((_word, at) => edge(at + 1)),
      turnEnd
    }
  })
}

/** The words of a text, each with its even share of a span of milliseconds. */
function timed(text: string, startMs: number, endMs: number): SttWord[] {
  const spoken = text.split(/\s+/).filter((word) => word !== "")
  const edge = (word: number): number => Math.round(startMs + (word * (endMs - startMs)) / spoken.length)
  return spoken.map((word, at) => ({ text: word, startMs: edge(at), endMs: edge(at + 1) }))
}

function segmentOf(words: SttWord[]): SttSegment {
  const startMs = Math.min(...words.map((word) => word.startMs))
  const endMs = Math.max(...words.map((word) => word.endMs))
  return { text: words.map((word) => word.text).join(" "), startMs, endMs, words }
}
