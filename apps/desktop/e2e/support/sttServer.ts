import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { WebSocketServer, type WebSocket } from "ws"

/** A second of 16-bit mono audio at 16 kHz, in bytes. */
const SECOND_OF_AUDIO_BYTES = 32_000

export interface ScriptedSttServer {
  /** The address a core is given in place of the provider's own. */
  url: string
  /** How many streams were opened, and how much audio they were sent in all. */
  heard(): { streams: number; audioBytes: number }
  /**
   * Has every stream that is open say words, as Deepgram says them: still in progress, or finished, which also ends the
   * speaker's turn. Words in progress and the finished line that follows them are timed alike, as one utterance.
   */
  say(text: string, how: "partial" | "final"): void
}

/** One connection of a core's: a stream of one channel's audio. */
interface Stream {
  socket: WebSocket
  audioBytes: number
  /** Where the last finished line ended on the stream's own clock, in seconds. The next utterance begins after it. */
  saidToSeconds: number
}

/** Words as Deepgram says them, each timed on the stream's clock: in progress, or finished with the pause that ends a turn. */
function results(text: string, final: boolean, fromSeconds: number): { message: unknown; toSeconds: number } {
  const said = text.split(" ").filter((word) => word !== "")
  const words = said.map((word, index) => ({ word, start: fromSeconds + 0.1 + index * 0.15, end: fromSeconds + 0.2 + index * 0.15 }))
  const message = { type: "Results", is_final: final, speech_final: final, channel: { alternatives: [{ transcript: text, words }] } }
  return { message, toSeconds: words.at(-1)?.end ?? fromSeconds }
}

function hear(stream: Stream, data: unknown, isBinary: boolean): number {
  if (!isBinary) {
    // The one message of the client's that needs an answer: it asks for the stream to end.
    if (String(data).includes('"CloseStream"')) {
      stream.socket.send(JSON.stringify({ type: "Metadata" }))
      stream.socket.close(1000)
    }
    return 0
  }
  const bytes = Buffer.isBuffer(data) ? data.length : 0
  const secondsBefore = Math.floor(stream.audioBytes / SECOND_OF_AUDIO_BYTES)
  stream.audioBytes += bytes
  // Deepgram answers audio in which nobody speaks as well, with a result that holds no words: a client that has
  // heard nothing of its provider for long takes the stream for a dead one.
  if (Math.floor(stream.audioBytes / SECOND_OF_AUDIO_BYTES) > secondsBefore) {
    stream.socket.send(JSON.stringify(results("", false, stream.saidToSeconds).message))
  }
  return bytes
}

/**
 * Plays Deepgram's part on a socket of this Mac: it takes each stream's audio, says what the test has it say, and
 * ends a stream that asks to be ended. No test reaches a real provider or uses a real key.
 */
export async function scriptedSttServer(): Promise<{ stt: ScriptedSttServer; close(): Promise<void> }> {
  const server = new WebSocketServer({ host: "localhost", port: 0 })
  await once(server, "listening")
  const heard = { streams: 0, audioBytes: 0 }
  const open = new Set<Stream>()
  server.on("connection", (socket) => {
    heard.streams += 1
    const stream: Stream = { socket, audioBytes: 0, saidToSeconds: 0 }
    open.add(stream)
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
