import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"

/** A second of 16-bit mono audio at 16 kHz, in bytes. */
const SECOND_OF_AUDIO_BYTES = 32_000

/** What a stretch of audio holds: its loudest sample, and the pitch its changes of sign give when it is one tone. */
export interface Sound {
  peak: number
  hertz: number
}

/** A stream as its core opened it, and what it was last sent. */
interface HeardStream {
  /** The request's `Authorization` header, which is how Deepgram is handed a key; null when it came without one. */
  authorization: string | null
  /** The parameters in the request's address. Two of them say how the audio is to be read: `encoding` and `sample_rate`. */
  parameters: Record<string, string>
  /** What the stream was sent last, a second of it at 16 kHz at the most, measured at the rate the request gave. */
  lastSecond: Sound
  /** Each list of key terms the stream was asked to listen for, in the order they came; none for a stream that was sent no list. */
  keyterms: string[][]
}

export interface ScriptedSttServer {
  /** The address a core is given in place of the provider's own. */
  url: string
  /** How many streams were opened, and how much audio they were sent in all. */
  heard(): { streams: number; audioBytes: number }
  /** Every stream that was opened, open or not, in the order they were opened. */
  streams(): HeardStream[]
  /**
   * Has every stream that is open say words, as Deepgram says them: still in progress, or finished, which also ends the
   * speaker's turn. Words in progress and the finished line that follows them are timed alike, as one utterance.
   */
  say(text: string, how: "partial" | "final"): void
}

/** The key terms a Configure message asks for: the texts of its list. */
function keytermsOf(message: string): string[] {
  const asked: unknown = JSON.parse(message)
  const terms: unknown = typeof asked === "object" && asked !== null && "keyterms" in asked ? asked.keyterms : []
  return Array.isArray(terms) ? terms.filter((term) => typeof term === "string") : []
}

/** One connection of a core's: a stream of one channel's audio. */
interface Stream {
  socket: WebSocket
  authorization: string | null
  parameters: Record<string, string>
  audioBytes: number
  /** The audio it was sent last, a second of it at the most. Nothing is kept of what came before. */
  recent: Buffer
  /** Where the last finished line ended on the stream's own clock, in seconds. The next utterance begins after it. */
  saidToSeconds: number
  keyterms: string[][]
}

/** Words as Deepgram says them, each timed on the stream's clock: in progress, or finished with the pause that ends a turn. */
function results(text: string, final: boolean, fromSeconds: number): { message: unknown; toSeconds: number } {
  const said = text.split(" ").filter((word) => word !== "")
  const words = said.map((word, index) => ({ word, start: fromSeconds + 0.1 + index * 0.15, end: fromSeconds + 0.2 + index * 0.15 }))
  const message = { type: "Results", is_final: final, speech_final: final, channel: { alternatives: [{ transcript: text, words }] } }
  return { message, toSeconds: words.at(-1)?.end ?? fromSeconds }
}

/**
 * Measures 16-bit samples that are read at `rateHz`. A tone changes sign twice in each of its periods, and silence
 * never does: its pitch is 0.
 */
export function soundOf(samples: Int16Array, rateHz: number): Sound {
  let peak = 0
  let changes = 0
  let sign = 0
  for (const sample of samples) {
    peak = Math.max(peak, Math.abs(sample))
    if (sample === 0) continue
    if (sign !== 0 && Math.sign(sample) !== sign) changes += 1
    sign = Math.sign(sample)
  }
  return { peak, hertz: samples.length === 0 ? 0 : (changes * rateHz) / (2 * samples.length) }
}

/** What a stream was last sent, as the samples its request said they are: 16 bits each, the low byte first. */
function lastSecond(stream: Stream): Sound {
  const samples = Int16Array.from({ length: Math.floor(stream.recent.length / 2) }, (_, index) => stream.recent.readInt16LE(index * 2))
  return soundOf(samples, Number(stream.parameters.sample_rate))
}

function hear(stream: Stream, data: unknown, isBinary: boolean): number {
  if (!isBinary) {
    const text = String(data)
    // The two messages of the client's that need an answer: one asks for the stream to end, one changes its key terms.
    if (text.includes('"CloseStream"')) {
      stream.socket.send(JSON.stringify({ type: "Metadata" }))
      stream.socket.close(1000)
    } else if (text.includes('"Configure"')) {
      const keyterms = keytermsOf(text)
      stream.keyterms.push(keyterms)
      stream.socket.send(JSON.stringify({ type: "ConfigureSuccess", keyterms }))
    }
    return 0
  }
  const audio = Buffer.isBuffer(data) ? data : Buffer.alloc(0)
  const bytes = audio.length
  const secondsBefore = Math.floor(stream.audioBytes / SECOND_OF_AUDIO_BYTES)
  stream.audioBytes += bytes
  stream.recent = Buffer.concat([stream.recent, audio]).subarray(-SECOND_OF_AUDIO_BYTES)
  // Deepgram answers audio in which nobody speaks as well, with a result that holds no words: a client that has
  // heard nothing of its provider for long takes the stream for a dead one.
  if (Math.floor(stream.audioBytes / SECOND_OF_AUDIO_BYTES) > secondsBefore) {
    stream.socket.send(JSON.stringify(results("", false, stream.saidToSeconds).message))
  }
  return bytes
}

/**
 * Plays Deepgram's part on a socket of this Mac: it takes each stream's audio and the key terms it is asked to listen for,
 * says what the test has it say, and ends a stream that asks to be ended. No test reaches a real provider or uses a real key.
 */
export async function scriptedSttServer(): Promise<{ stt: ScriptedSttServer; close(): Promise<void> }> {
  const server = new WebSocketServer({ host: "localhost", port: 0 })
  await once(server, "listening")
  const heard = { streams: 0, audioBytes: 0 }
  const open = new Set<Stream>()
  const opened: Stream[] = []
  server.on("connection", (socket, request) => {
    heard.streams += 1
    const authorization = request.headers.authorization ?? null
    const parameters = Object.fromEntries(new URL(request.url ?? "/", "ws://localhost").searchParams)
    const stream: Stream = { socket, authorization, parameters, audioBytes: 0, recent: Buffer.alloc(0), saidToSeconds: 0, keyterms: [] }
    open.add(stream)
    opened.push(stream)
    socket.on("close", () => open.delete(stream))
    socket.on("message", (data, isBinary) => {
      heard.audioBytes += hear(stream, data, isBinary)
    })
  })
  const { port } = server.address() as AddressInfo
  return {
    stt: {
      url: `ws://localhost:${port}`,
      heard: () => ({ ...heard }),
      streams: () =>
        opened.map((stream) => ({
          authorization: stream.authorization,
          parameters: { ...stream.parameters },
          lastSecond: lastSecond(stream),
          keyterms: stream.keyterms.map((terms) => [...terms])
        })),
      say(text, how) {
        for (const stream of open) {
          const { message, toSeconds } = results(text, how === "final", stream.saidToSeconds)
          stream.socket.send(JSON.stringify(message))
          if (how === "final") stream.saidToSeconds = toSeconds
        }
      }
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of server.clients) socket.terminate()
        server.close(() => resolve())
      })
  }
}
