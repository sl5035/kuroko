// The address, parameters, messages and close codes here are the ones Deepgram's documentation gave on 2026-12-04 (developers.deepgram.com:
// the live audio reference, the pages on control messages and errors); its Error message was read on the page on Configure on 2026-12-06.
import { AUDIO_SAMPLE_RATE_HZ } from "@kuroko/protocol"
import { z } from "zod"
import { openStream, type CloudSttOptions, type CloudSttProvider, type Dialect, type Wire } from "./stream"
import type { SttSegment } from "./types"

export const DEEPGRAM_HOST = "api.deepgram.com"

const ADDRESS = `wss://${DEEPGRAM_HOST}/v1/listen`
const PARAMETERS: Readonly<Record<string, string>> = {
  model: "nova-3",
  encoding: "linear16",
  sample_rate: String(AUDIO_SAMPLE_RATE_HZ),
  smart_format: "true",
  // Formatting alone holds a line that may end in a number or a date, and the end of its turn, for up to 3 s of silence.
  // With this the provider does not wait, and formats fewer such endings: so its page on smart formatting said on 2026-12-05.
  no_delay: "true",
  // Words that may still change, as they are heard; the end of an utterance is told from them too.
  interim_results: "true",
  // A pause this long ends a turn. Left to itself the provider ends one after 10 ms, between any two words.
  endpointing: "300",
  // A second sign that a turn ended, for when noise hides the pause; 1000 ms is the least the provider takes.
  utterance_end_ms: "1000",
  // The audio and what was said in it are kept no longer than it takes to answer, and train nothing.
  mip_opt_out: "true",
  // Key terms are names. The provider says this keeps those given in an address out of its records of the account's use; of
  // those sent in a Configure message, as here, its pages said nothing on 2026-12-06.
  redact_usage: "true"
}
const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
// The provider asks for 20 to 100 ms of audio in a message, and takes whatever is left at the end.
const AUDIO = { least: 20 * SAMPLES_PER_MS, most: 100 * SAMPLES_PER_MS, leastAtEnd: 0 }
// The provider closes a stream that hears nothing for 10 seconds, and asks for this every 3 to 5 while no audio flows.
const KEEP_ALIVE = { everyMs: 3_000, message: { type: "KeepAlive" } }
const MOST_KEYTERMS = 100
const KEYTERM_LIMIT_EXCEEDED = "CONFIGURE_KEYTERM_LIMIT_EXCEEDED"
// Why the provider says it refused a change, by the codes its page on Configure lists; any other text of its own is not logged.
const REFUSAL_CODES: ReadonlySet<string> = new Set([
  KEYTERM_LIMIT_EXCEEDED,
  "CONFIGURE_KEYTERMS_NOT_SUPPORTED",
  "CONFIGURE_ALREADY_PENDING",
  "CONFIGURE_INTERNAL_ERROR"
])
// The close code for audio the provider could not read.
const POLICY_VIOLATION = 1008

const ALTERNATIVE_SCHEMA = z.object({
  transcript: z.string(),
  words: z.array(z.object({ word: z.string(), punctuated_word: z.string().optional(), start: z.number(), end: z.number() }))
})
const RESULTS_SCHEMA = z.object({
  type: z.literal("Results"),
  is_final: z.boolean().default(false),
  speech_final: z.boolean().default(false),
  channel: z.object({ alternatives: z.array(ALTERNATIVE_SCHEMA) })
})
const MESSAGE_SCHEMA = z.discriminatedUnion("type", [
  RESULTS_SCHEMA,
  z.object({ type: z.literal("UtteranceEnd") }),
  z.object({ type: z.literal("Metadata") }),
  z.object({ type: z.literal("ConfigureSuccess") }),
  z.object({ type: z.literal("ConfigureFailure"), code: z.string() }),
  z.object({ type: z.literal("Error") })
])

type Message = z.output<typeof MESSAGE_SCHEMA>

/** Builds the Deepgram provider: one connection for each stream, on the user's own key. */
export function createDeepgramProvider(options: CloudSttOptions): CloudSttProvider {
  return {
    name: "deepgram",
    open: ({ keyterms, listener }) => openStream(options, listener, (wire) => deepgram(wire, options, keyterms))
  }
}

function deepgram(wire: Wire, options: CloudSttOptions, keyterms: string[]): Dialect<Message> {
  let connected = false
  // The provider takes one change of key terms at a time: `asked` awaits its answer, `wanted` is the newest list not yet sent.
  let wanted: string[] | undefined = keyterms.length > 0 ? allowed(keyterms) : undefined
  let asked: string[] | undefined
  // Where the last final line ended, for as long as the turn it belongs to is open.
  let turnOpenUntil: number | undefined

  function ask(): void {
    if (!connected || asked !== undefined || wanted === undefined) return
    asked = wanted
    wanted = undefined
    wire.say({ type: "Configure", keyterms: asked })
  }

  /** Says what the provider made of the change that awaited its answer: how many terms, and never which. */
  function note(failure?: string): void {
    if (asked === undefined) return
    const fields = { provider: "deepgram", terms: asked.length }
    if (failure === undefined) options.logger.info("stt", "keyterms_taken", fields)
    else options.logger.warn("stt", "keyterms_refused", { ...fields, code: REFUSAL_CODES.has(failure) ? failure : "other" })
  }

  function answered(failure?: string): void {
    const refused = asked
    asked = undefined
    // The limit is in tokens, which cannot be counted here: a list over it is cut to its first half, unless a newer one waits.
    if (failure === KEYTERM_LIMIT_EXCEEDED && wanted === undefined && refused !== undefined && refused.length > 1) {
      wanted = refused.slice(0, Math.floor(refused.length / 2))
    }
    ask()
  }

  function hearError(): void {
    // The provider's words quote the message it could not read, key terms and all: the log says only that it refused one.
    options.logger.warn("stt", "provider_error", { provider: "deepgram", configuring: asked !== undefined })
    // The stream goes on with the settings it had, so a change that awaited its answer has it, and is not asked again.
    answered()
  }

  function endTurn(): void {
    // The end of an utterance that follows the pause which already ended the turn says nothing new.
    if (turnOpenUntil === undefined) return
    wire.turnEnd(turnOpenUntil)
    turnOpenUntil = undefined
  }

  function hearResults(results: z.output<typeof RESULTS_SCHEMA>): void {
    const segment = segmentOf(results.channel.alternatives[0])
    if (segment !== undefined && results.is_final) {
      wire.final(segment)
      turnOpenUntil = segment.endMs
    } else if (segment !== undefined) {
      wire.partial(segment)
    }
    // The pause that ends a turn is told on a final result, which may itself hold no words.
    if (results.is_final && results.speech_final) endTurn()
  }

  return {
    provider: "deepgram",
    url: addressFor(options.url),
    headers: { Authorization: `Token ${options.apiKey}` },
    audio: AUDIO,
    schema: MESSAGE_SCHEMA,
    lastMessage: { type: "CloseStream" },
    keepAlive: KEEP_ALIVE,
    opened() {
      connected = true
      ask()
      // The provider reads the key in the handshake, and refuses there a key it does not take.
      wire.accepted()
    },
    received(message) {
      if (message.type === "Results") hearResults(message)
      else if (message.type === "UtteranceEnd") endTurn()
      else if (message.type === "Metadata") wire.finished()
      else if (message.type === "Error") hearError()
      else {
        const failure = message.type === "ConfigureFailure" ? message.code : undefined
        note(failure)
        answered(failure)
      }
    },
    updateKeyterms(terms) {
      wanted = allowed(terms)
      ask()
    },
    // Every other close the provider documents is its own failure or the network's.
    failureOf: (code) => (code === POLICY_VIOLATION ? "bad_request" : "unavailable")
  }
}

function addressFor(base: string | undefined): string {
  const url = new URL(base ?? ADDRESS)
  for (const [name, value] of Object.entries(PARAMETERS)) url.searchParams.set(name, value)
  return url.href
}

function allowed(terms: string[]): string[] {
  return terms.slice(0, MOST_KEYTERMS)
}

/** The words of a result as a segment, or undefined when it holds none; the provider counts time in seconds. */
function segmentOf(heard: z.output<typeof ALTERNATIVE_SCHEMA> | undefined): SttSegment | undefined {
  const first = heard?.words[0]
  const last = heard?.words.at(-1)
  if (heard === undefined || first === undefined || last === undefined) return undefined
  const ms = (seconds: number): number => seconds * 1000
  const words = heard.words.map((word) => ({ text: word.punctuated_word ?? word.word, startMs: ms(word.start), endMs: ms(word.end) }))
  return { text: heard.transcript, startMs: ms(first.start), endMs: ms(last.end), words }
}
