// The address, parameters, messages and close codes here are the ones AssemblyAI's streaming documentation (assemblyai.com/docs/streaming)
// gave on 2026-12-04; its inactivity timeout and its KeepAlive message were read there on 2026-12-05, its language setting on 2026-12-06.
import { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"
import { z } from "zod"
import { openStream, type CloudSttOptions, type CloudSttProvider, type Dialect, type Wire } from "./stream"
import type { SttFailure } from "./types"

export const ASSEMBLYAI_HOST = "streaming.assemblyai.com"

const ADDRESS = `wss://${ASSEMBLYAI_HOST}/v3/ws`
// The provider's model for note-taking; its other streaming models are tuned for voice agents.
const MODEL = "assemblyai-stt-3-7-realtime"
// The provider ends a session at three hours, and bills one for as long as it is open.
const MAX_STREAM_MS = 3 * 60 * 60 * 1000
const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
// The provider asks for 50 to 100 ms of audio in a message, and ends the session over one shorter than 20 ms.
const AUDIO = { least: 50 * SAMPLES_PER_MS, most: 100 * SAMPLES_PER_MS, leastAtEnd: 20 * SAMPLES_PER_MS }
// A Mac that sleeps or loses its network ends no session, and one nobody ends is billed until the three-hour limit:
// the provider is asked to end a session it is sent nothing for so many seconds.
const INACTIVITY_TIMEOUT_S = 30
// Kuroko hears English only, and the provider calls one known language its most reliable setting: left unset, it
// guesses the language turn by turn. The setting is a bias, not a filter.
const LANGUAGES: readonly string[] = ["en"]
// Sent while no audio flows, so that only a session nothing reaches any more is ended for inactivity.
const KEEP_ALIVE = { everyMs: 10_000, message: { type: "KeepAlive" } }
const MOST_KEYTERMS = 100
// The provider ignores a longer key term, so one would only take the place of a term that counts.
const LONGEST_KEYTERM = 50
const UNAUTHORIZED = 1008
// The codes for a message or a stretch of audio that the provider would not take.
const REFUSED_INPUT: ReadonlySet<number> = new Set([3006, 3007])
const TOO_MANY_NEW_SESSIONS = "Too many concurrent sessions"
const WENT_QUIET = "Session terminated due to inactivity"

const TURN_SCHEMA = z.object({
  type: z.literal("Turn"),
  end_of_turn: z.boolean(),
  turn_is_formatted: z.boolean(),
  transcript: z.string(),
  words: z.array(z.object({ text: z.string(), start: z.number(), end: z.number() }))
})
const MESSAGE_SCHEMA = z.discriminatedUnion("type", [
  z.object({ type: z.literal("Begin") }),
  z.object({ type: z.literal("SpeechStarted") }),
  TURN_SCHEMA,
  z.object({ type: z.literal("Termination") }),
  z.object({ type: z.literal("Error"), error_code: z.number(), error: z.string() })
])

type Message = z.output<typeof MESSAGE_SCHEMA>

/** Builds the AssemblyAI provider: one session for each stream, on the user's own key. */
export function createAssemblyAiProvider(options: CloudSttOptions): CloudSttProvider {
  return {
    name: "assemblyai",
    maxStreamMs: MAX_STREAM_MS,
    open: ({ keyterms, listener }) => openStream(options, listener, (wire) => assemblyAi(wire, options, keyterms))
  }
}

function assemblyAi(wire: Wire, options: CloudSttOptions, keyterms: string[]): Dialect<Message> {
  // The provider takes new settings only once the session has begun, so key terms given before then wait here. Those the stream
  // is opened with wait too, and never ride the address: a list of names can outgrow what an address may hold.
  let began = false
  let waiting: string[] | undefined = keyterms.length > 0 ? allowed(keyterms) : undefined

  function begin(): void {
    began = true
    if (waiting !== undefined) wire.say(replacing(waiting))
    waiting = undefined
    // The connection opens before the provider has read the key: it answers a key it takes with Begin, and refuses one in an Error.
    wire.accepted()
  }

  return {
    provider: "assemblyai",
    url: addressFor(options.url),
    headers: { Authorization: options.apiKey },
    audio: AUDIO,
    schema: MESSAGE_SCHEMA,
    lastMessage: { type: "Terminate" },
    keepAlive: KEEP_ALIVE,
    received(message) {
      if (message.type === "Begin") begin()
      else if (message.type === "Turn") hearTurn(wire, message)
      else if (message.type === "Termination") wire.finished()
      else if (message.type === "Error") wire.failed(failureOf(message.error_code, message.error), message.error_code)
    },
    updateKeyterms(terms) {
      if (began) wire.say(replacing(allowed(terms)))
      else waiting = allowed(terms)
    },
    failureOf
  }
}

function addressFor(base: string | undefined): string {
  const url = new URL(base ?? ADDRESS)
  url.searchParams.set("speech_model", MODEL)
  url.searchParams.set("sample_rate", String(AUDIO_SAMPLE_RATE_HZ))
  url.searchParams.set("encoding", "pcm_s16le")
  url.searchParams.set("inactivity_timeout", String(INACTIVITY_TIMEOUT_S))
  url.searchParams.set("language_codes", JSON.stringify(LANGUAGES))
  return url.href
}

/** The key terms the provider will take: the first hundred of those it does not ignore. */
function allowed(terms: string[]): string[] {
  return terms.filter((term) => term.length <= LONGEST_KEYTERM).slice(0, MOST_KEYTERMS)
}

function replacing(keyterms: string[]): object {
  return { type: "UpdateConfiguration", keyterms_prompt: keyterms }
}

function hearTurn(wire: Wire, turn: z.output<typeof TURN_SCHEMA>): void {
  const first = turn.words[0]
  const last = turn.words.at(-1)
  // Noise can open a turn that ends with nothing said; the provider says to ignore it.
  if (first === undefined || last === undefined) return
  const words = turn.words.map((word) => ({ text: word.text, startMs: word.start, endMs: word.end }))
  const segment = { text: turn.transcript, startMs: first.start, endMs: last.end, words }
  // A turn is complete on the message that is both its end and formatted; every message before it replaces the last.
  if (turn.end_of_turn && turn.turn_is_formatted) {
    wire.final(segment)
    wire.turnEnd(segment.endMs)
  } else {
    wire.partial(segment)
  }
}

/** What the provider's reason for ending a stream says went wrong: its code, and the text of its error or of its close. */
function failureOf(code: number, text: string): SttFailure {
  // One code covers a refused key or account and too many new sessions in a minute, and only the text tells them apart.
  if (code === UNAUTHORIZED) return text.includes(TOO_MANY_NEW_SESSIONS) ? "rate_limited" : "auth"
  // A session ended for inactivity comes under the code of a refused message, and nothing that was sent was wrong.
  return REFUSED_INPUT.has(code) && !text.includes(WENT_QUIET) ? "bad_request" : "unavailable"
}
