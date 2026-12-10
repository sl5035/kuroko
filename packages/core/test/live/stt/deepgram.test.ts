import { describe, expect, test } from "vitest"
import { createDeepgramProvider } from "../../../src/live/stt/deepgram"
import { createAllowList, HostNotAllowedError } from "../../../src/platform/http"
import { createTestPlatform, type ScriptedSocket } from "../../../src/testing/index"
import { CountingClock } from "../../platform/support"
import { audio, audioOf, hasSettled, kindsOf, listening, settle, speak, textsOf } from "./support"

// Every message the provider sends in these tests is written the way its documentation showed it on 2026-12-04,
// and its Error message the way the page on Configure showed it on 2026-12-06.
const KEY = "made-up-deepgram-key-71c04e"
const HOST = "api.deepgram.com"
const REQUEST_ID = "9d2f6b1c-4a7e-4c58-b3a1-0e5d8f2a6c47"
const METADATA = JSON.stringify({
  type: "Metadata",
  transaction_key: "deprecated",
  request_id: REQUEST_ID,
  sha256: "5f70bf18a086007016e948b04aed3b82103a36bea41755b6cddfaf10ace3c6ef",
  created: "2026-12-04T10:15:00.000Z",
  duration: 12.5,
  channels: 1
})
const UTTERANCE_END = JSON.stringify({ type: "UtteranceEnd", channel: [0, 1], last_word_end: 3.18 })
// What the provider answers a message it could not read with. Its words quote what it was sent: here, a key term.
const SCHEMA_ERROR = JSON.stringify({
  type: "Error",
  variant: "SchemaError",
  description: "Could not deserialize last text message: unknown field `keyterm`, expected one of `features`, `keyterms`",
  message: '{"type": "Configure", "keyterm": ["Priya Raman"]}'
})

// A word as the provider times it, in seconds that are seldom round, and the milliseconds the listener should hear for it.
type Word = [word: string, punctuated: string, startSeconds: number, endSeconds: number, startMs: number, endMs: number]

const WHO_OWNS: Word[] = [
  ["who", "Who", 1.1999999, 1.4200001, 1200, 1420],
  ["owns", "owns", 1.4599999, 1.8099998, 1460, 1810],
  ["the", "the", 1.8499999, 1.9600001, 1850, 1960]
]
const BILLING: Word[] = [
  ["billing", "billing", 2.0, 2.4699998, 2000, 2470],
  ["migration", "migration?", 2.5100002, 3.1799998, 2510, 3180]
]
const SILENCE: Word[] = []

type Kind = "interim" | "interim at a pause" | "final" | "final at a pause"

/** A Results message for a stretch of the stream; each kind is a pair of flags the provider's pages show. */
function results(words: Word[], kind: Kind, punctuated = true): string {
  const transcript = words.map(([word, formatted]) => (punctuated ? formatted : word)).join(" ")
  const start = words[0]?.[2] ?? 4
  return JSON.stringify({
    type: "Results",
    channel_index: [0, 1],
    duration: (words.at(-1)?.[3] ?? 5) - start,
    start,
    is_final: kind.startsWith("final"),
    speech_final: kind.endsWith("at a pause"),
    channel: {
      alternatives: [
        {
          transcript,
          confidence: 0.99,
          words: words.map(([word, formatted, from, to]) => ({
            word,
            start: from,
            end: to,
            confidence: 0.99,
            ...(punctuated ? { punctuated_word: formatted } : {})
          }))
        }
      ]
    },
    metadata: {
      request_id: REQUEST_ID,
      model_info: { name: "general-nova-3", version: "2026-10-01.0", arch: "nova-3" },
      model_uuid: "1c6f0a3e-7b52-49d8-a4e9-63f0d7c2b815"
    },
    from_finalize: false
  })
}

function configured(keyterms: string[]): string {
  return JSON.stringify({ type: "ConfigureSuccess", request_id: REQUEST_ID, keyterms })
}

function notConfigured(code: string): string {
  return JSON.stringify({ type: "ConfigureFailure", request_id: REQUEST_ID, code, description: "The update was not applied." })
}

/** What the listener should hear for a stretch: its punctuated words in milliseconds, moved by `laterMs`. */
function segment(words: Word[], laterMs = 0) {
  const timed = words.map(([, formatted, , , startMs, endMs]) => ({ text: formatted, startMs: startMs + laterMs, endMs: endMs + laterMs }))
  return { text: timed.map((word) => word.text).join(" "), startMs: timed[0]?.startMs, endMs: timed.at(-1)?.endMs, words: timed }
}

/** The key terms of each Configure message the code sent, in order. */
function asked(socket: ScriptedSocket): unknown[] {
  return textsOf(socket).flatMap((message) =>
    typeof message === "object" && message !== null && "keyterms" in message ? [message.keyterms] : []
  )
}

/** A stream that has been asked for, on a connection that is not up yet. */
function connecting(options: { keyterms?: string[]; url?: string; hosts?: string[] } = {}) {
  const clock = new CountingClock()
  const platform = createTestPlatform({ allowList: createAllowList(options.hosts ?? [HOST]), clock })
  const provider = createDeepgramProvider({ sockets: platform.sockets, clock, logger: platform.logger, apiKey: KEY, url: options.url })
  const { listener, heard } = listening()
  const stream = provider.open({ keyterms: options.keyterms ?? [], listener })
  return { platform, clock, provider, stream, socket: platform.sockets.last(), heard }
}

/** A stream whose connection is up. */
function streaming(keyterms?: string[]) {
  const bench = connecting({ keyterms })
  bench.socket.open()
  return bench
}

describe("the Deepgram provider", () => {
  test("says which provider it is, and names no limit on how long a stream may live", () => {
    const { provider } = connecting()

    expect([provider.name, provider.maxStreamMs]).toEqual(["deepgram", undefined])
  })
})

describe("the connection a Deepgram stream asks for", () => {
  test("is the provider's live address with its model, the audio as it will be sent, and no keeping of what it hears", () => {
    const url = new URL(connecting({ keyterms: ["Priya Raman"] }).socket.url)

    expect(`${url.origin}${url.pathname}`).toBe("wss://api.deepgram.com/v1/listen")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      model: "nova-3",
      encoding: "linear16",
      sample_rate: "16000",
      smart_format: "true",
      // Without it the provider holds a line that may end in a number or a date for up to three seconds of silence.
      no_delay: "true",
      interim_results: "true",
      endpointing: "300",
      utterance_end_ms: "1000",
      mip_opt_out: "true",
      redact_usage: "true"
    })
  })

  test("carries the key in the Authorization header after the word Token, and nowhere else", () => {
    const { platform, stream, socket, heard } = streaming(["Priya Raman"])
    stream.send(audio(0, 1_600))
    stream.updateKeyterms(["billing migration"])
    socket.deliver(results(WHO_OWNS, "final at a pause"))
    socket.peerClose(1011, "NET-0001")

    expect(socket.options).toEqual({ headers: { Authorization: `Token ${KEY}` } })
    expect(socket.url).not.toContain(KEY)
    expect(JSON.stringify(textsOf(socket))).not.toContain(KEY)
    expect(JSON.stringify(heard)).not.toContain(KEY)
    platform.logger.assertNoContent([KEY])
  })

  test("goes to an address given in place of the provider's own, with the same parameters and the same header", () => {
    const { socket } = connecting({ url: "ws://localhost:8787/relay", hosts: ["localhost:8787"] })
    const url = new URL(socket.url)

    expect(`${url.origin}${url.pathname}`).toBe("ws://localhost:8787/relay")
    expect([url.searchParams.get("model"), url.searchParams.get("mip_opt_out")]).toEqual(["nova-3", "true"])
    expect(socket.options).toEqual({ headers: { Authorization: `Token ${KEY}` } })
  })

  test("is refused before anything is sent while the provider's host is not on the allow-list", () => {
    const platform = createTestPlatform()
    const { sockets, clock, logger } = platform
    const provider = createDeepgramProvider({ sockets, clock, logger, apiKey: KEY })

    expect(() => provider.open({ keyterms: ["Priya Raman"], listener: listening().listener })).toThrow(HostNotAllowedError)
    expect(platform.sockets.sockets).toEqual([])
    expect(platform.logger.records).toEqual([{ level: "warn", scope: "ws", event: "refused", fields: { host: HOST } }])
  })
})

describe("a Deepgram stream the provider takes", () => {
  /** A stream asked for with a listener of its own, which notes only that it was told the provider took it, and that it closed. */
  function taking() {
    const platform = createTestPlatform({ allowList: createAllowList([HOST]) })
    const { sockets, clock, logger } = platform
    const told: string[] = []
    const listener = { ...listening().listener, accepted: () => void told.push("accepted"), closed: () => void told.push("closed") }
    createDeepgramProvider({ sockets, clock, logger, apiKey: KEY }).open({ keyterms: [], listener })
    return { socket: platform.sockets.last(), told }
  }

  // The provider reads the key in the handshake and refuses there a key it does not take, so a connection that opens took it.
  test("tells its owner so once, as the connection opens, and not while it is still connecting", () => {
    const { socket, told } = taking()
    const whileConnecting = [...told]
    socket.open()
    socket.deliver(results(WHO_OWNS, "final at a pause"))
    socket.deliver(METADATA)

    expect(whileConnecting).toEqual([])
    expect(told).toEqual(["accepted"])
  })

  test.each([401, 402, 403, 429, 500])(
    "tells its owner nothing of it when the handshake is answered with HTTP %i, only that it closed",
    (status) => {
      const { socket, told } = taking()
      socket.refuse(status)

      expect(told).toEqual(["closed"])
    }
  )
})

describe("the audio a Deepgram stream sends", () => {
  test("goes in messages of 20 to 100 ms: a 20 ms frame is sent as it comes, and shorter ones are joined", () => {
    const { stream, socket } = streaming()
    stream.send(audio(0, 320))
    stream.send(audio(320, 320))
    for (let frame = 0; frame < 5; frame++) stream.send(audio(640 + frame * 160, 160))

    expect(audioOf(socket).map((message) => message.length)).toEqual([320, 320, 320, 320])
    expect(audioOf(socket).flat()).toEqual(Array.from(audio(0, 1_280)))
  })

  test("waits until 20 ms of it have come: a sample short of that, nothing is sent", () => {
    const { stream, socket } = streaming()
    stream.send(audio(0, 319))
    const sentBefore = audioOf(socket).length
    stream.send(audio(319, 1))

    expect(sentBefore).toBe(0)
    expect(audioOf(socket)).toEqual([Array.from(audio(0, 320))])
  })

  test("is cut into messages of 100 ms at most when a long stretch comes at once", () => {
    const { stream, socket } = streaming()
    stream.send(audio(0, 4_100))

    expect(audioOf(socket).map((message) => message.length)).toEqual([1_600, 1_600, 900])
    expect(audioOf(socket).flat()).toEqual(Array.from(audio(0, 4_100)))
  })

  test("waits while the connection is not up, and is sent in order once it is", () => {
    const { stream, socket } = connecting()
    stream.send(audio(0, 320))
    stream.send(audio(320, 320))
    stream.send(audio(640, 500))
    const sentBefore = socket.sent.length
    socket.open()
    stream.send(audio(1_140, 320))

    expect(sentBefore).toBe(0)
    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_140)), Array.from(audio(1_140, 320))])
  })

  test("waits five seconds at most: the oldest is dropped and counted, and every time is moved by what was dropped", () => {
    const { stream, socket, heard } = connecting()
    for (let frame = 0; frame < 275; frame++) stream.send(audio(frame * 320, 320))
    socket.open()
    socket.deliver(results(WHO_OWNS, "interim"))
    socket.deliver(results(WHO_OWNS, "final at a pause"))

    expect(audioOf(socket).flat()).toEqual(Array.from(audio(8_000, 80_000)))
    expect(stream.counts()).toEqual({ droppedSamples: 8_000, skippedMessages: 0 })
    expect(heard).toEqual([
      ["dropped", 8_000],
      ["partial", segment(WHO_OWNS, 500)],
      ["final", segment(WHO_OWNS, 500)],
      ["turnEnd", 2_460]
    ])
  })

  test("tells its owner once how much it dropped, when the connection is up and no more can go, and never from inside a call", () => {
    const { stream, socket, heard } = connecting()
    for (let frame = 0; frame < 400; frame++) stream.send(audio(frame * 320, 320))
    const whileItWaited = [...heard]
    socket.open()
    const onceItWasUp = [...heard]
    for (let frame = 400; frame < 800; frame++) stream.send(audio(frame * 320, 320))

    expect(whileItWaited).toEqual([])
    expect(onceItWasUp).toEqual([["dropped", 48_000]])
    expect(heard).toEqual([["dropped", 48_000]])
    expect(audioOf(socket).flat()).toEqual(Array.from(audio(48_000, 208_000)))
  })

  test("tells its owner of no dropped audio when all of it could wait, nor when the connection never came up", async () => {
    const waited = connecting()
    for (let frame = 0; frame < 250; frame++) waited.stream.send(audio(frame * 320, 320))
    waited.socket.open()
    const neverUp = connecting()
    for (let frame = 0; frame < 400; frame++) neverUp.stream.send(audio(frame * 320, 320))
    neverUp.socket.peerClose(1006)
    await settle()

    expect(waited.heard).toEqual([])
    expect(neverUp.heard).toEqual([
      ["closed", { failure: "unavailable", code: undefined, message: "deepgram speech-to-text failed: unavailable" }]
    ])
    expect(neverUp.stream.counts().droppedSamples).toBe(48_000)
  })
})

describe("what a Deepgram stream hears", () => {
  test("an interim result is a partial call: its words as punctuated, with the provider's seconds as milliseconds", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS.slice(0, 2), "interim"))
    socket.deliver(results(WHO_OWNS, "interim"))

    expect(heard).toEqual([
      [
        "partial",
        {
          text: "Who owns",
          startMs: 1200,
          endMs: 1810,
          words: [
            { text: "Who", startMs: 1200, endMs: 1420 },
            { text: "owns", startMs: 1460, endMs: 1810 }
          ]
        }
      ],
      ["partial", segment(WHO_OWNS)]
    ])
  })

  test("a final result is a final call, and ends no turn while the speaker has not paused", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "interim"))
    socket.deliver(results(WHO_OWNS, "final"))

    expect(heard.slice(1)).toEqual([["final", segment(WHO_OWNS)]])
  })

  test("a final result at a pause is a final call, then a turn end where its last word ended", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "final"))
    socket.deliver(results(BILLING, "final at a pause"))

    expect(heard).toEqual([
      ["final", segment(WHO_OWNS)],
      ["final", segment(BILLING)],
      ["turnEnd", 3180]
    ])
  })

  test("a pause told on a result that is not final ends no turn: the words may still change", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "final"))
    socket.deliver(results(BILLING, "interim at a pause"))

    expect(heard).toEqual([
      ["final", segment(WHO_OWNS)],
      ["partial", segment(BILLING)]
    ])
  })

  test("a pause told on a result with no words ends the turn where the last final line ended", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "final"))
    socket.deliver(results(SILENCE, "final at a pause"))

    expect(heard).toEqual([
      ["final", segment(WHO_OWNS)],
      ["turnEnd", 1960]
    ])
  })

  test("the end of an utterance ends a turn that no pause ended, and says nothing new after one that did", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "final"))
    socket.deliver(UTTERANCE_END)
    socket.deliver(results(BILLING, "final at a pause"))
    socket.deliver(UTTERANCE_END)

    expect(heard).toEqual([
      ["final", segment(WHO_OWNS)],
      ["turnEnd", 1960],
      ["final", segment(BILLING)],
      ["turnEnd", 3180]
    ])
  })

  test("results with no words, as silence gives them, lead to no call", () => {
    const { stream, socket, heard } = streaming()
    socket.deliver(results(SILENCE, "interim"))
    socket.deliver(results(SILENCE, "final"))
    socket.deliver(results(SILENCE, "final at a pause"))
    socket.deliver(UTTERANCE_END)

    expect(heard).toEqual([])
    expect(stream.counts().skippedMessages).toBe(0)
  })

  test("words the provider gives no punctuated form for are taken as it heard them", () => {
    const { socket, heard } = streaming()
    socket.deliver(results(WHO_OWNS, "final", false))

    const words = [
      { text: "who", startMs: 1200, endMs: 1420 },
      { text: "owns", startMs: 1460, endMs: 1810 },
      { text: "the", startMs: 1850, endMs: 1960 }
    ]
    expect(heard).toEqual([["final", { text: "who owns the", startMs: 1200, endMs: 1960, words }]])
  })

  test.each([
    ["text that is not JSON", "Who owns the billing migration?"],
    ["JSON that is no message", "[]"],
    ["a message of a kind it never asked for", JSON.stringify({ type: "SpeechStarted", channel: [0, 1], timestamp: 1.2 })],
    ["results without a channel", JSON.stringify({ type: "Results", channel_index: [0, 1], duration: 1, start: 0, is_final: true })],
    ["bytes", Uint8Array.from([1, 2, 3, 4])]
  ])("skips %s and counts it, and goes on hearing", (_label, unreadable) => {
    const { stream, socket, heard } = streaming()
    const countsAtFirst = stream.counts()
    socket.deliver(unreadable)
    socket.deliver(unreadable)
    socket.deliver(results(WHO_OWNS, "interim"))

    expect(heard).toEqual([["partial", segment(WHO_OWNS)]])
    expect([countsAtFirst, stream.counts()]).toEqual([
      { droppedSamples: 0, skippedMessages: 0 },
      { droppedSamples: 0, skippedMessages: 2 }
    ])
    expect(socket.state).toBe("open")
  })
})

describe("the key terms of a Deepgram stream", () => {
  test("are sent in a Configure message as soon as the connection is up, before any audio, and never in the address", () => {
    const { stream, socket } = connecting({ keyterms: ["Priya Raman", "billing migration", "PLAT-2291"] })
    stream.send(audio(0, 640))
    socket.open()

    expect(new URL(socket.url).searchParams.has("keyterm")).toBe(false)
    expect(kindsOf(socket)).toEqual(["text", "audio"])
    expect(textsOf(socket)).toEqual([{ type: "Configure", keyterms: ["Priya Raman", "billing migration", "PLAT-2291"] }])
  })

  test("are not mentioned when the stream is opened with none", () => {
    const { socket } = streaming()

    expect(socket.sent).toEqual([])
  })

  test("are the first hundred of those given", () => {
    const terms = Array.from({ length: 103 }, (_value, index) => `term ${index}`)
    const { stream, socket } = streaming(terms)
    socket.deliver(configured(terms.slice(0, 100)))
    stream.updateKeyterms([...terms].reverse())

    expect(asked(socket)).toEqual([terms.slice(0, 100), [...terms].reverse().slice(0, 100)])
  })

  test("are replaced mid-stream by a Configure message, and cleared by an empty list", () => {
    const { stream, socket } = streaming()
    stream.updateKeyterms(["Tomas Lindqvist", "billing migration"])
    socket.deliver(configured(["Tomas Lindqvist", "billing migration"]))
    stream.updateKeyterms([])

    expect(textsOf(socket)).toEqual([
      { type: "Configure", keyterms: ["Tomas Lindqvist", "billing migration"] },
      { type: "Configure", keyterms: [] }
    ])
  })

  test("are replaced one change at a time: the next waits for the provider's answer, and only the newest waiting is sent", () => {
    const { stream, socket } = streaming(["Priya Raman"])
    stream.updateKeyterms(["Tomas Lindqvist"])
    stream.updateKeyterms(["billing migration"])
    const askedBeforeTheAnswer = asked(socket)
    socket.deliver(configured(["Priya Raman"]))
    socket.deliver(configured(["billing migration"]))

    expect(askedBeforeTheAnswer).toEqual([["Priya Raman"]])
    expect(asked(socket)).toEqual([["Priya Raman"], ["billing migration"]])
  })

  test("replaced before the connection is up, the newest are the ones sent", () => {
    const { stream, socket } = connecting({ keyterms: ["Priya Raman"] })
    stream.updateKeyterms(["Tomas Lindqvist"])
    socket.open()

    expect(asked(socket)).toEqual([["Tomas Lindqvist"]])
  })

  test("over the provider's limit are cut to their first half and asked again, until it takes them", () => {
    const terms = Array.from({ length: 9 }, (_value, index) => `a long made-up name ${index}`)
    const { socket } = streaming(terms)
    socket.deliver(notConfigured("CONFIGURE_KEYTERM_LIMIT_EXCEEDED"))
    socket.deliver(notConfigured("CONFIGURE_KEYTERM_LIMIT_EXCEEDED"))
    socket.deliver(configured(terms.slice(0, 2)))

    expect(asked(socket)).toEqual([terms, terms.slice(0, 4), terms.slice(0, 2)])
  })

  test("over the limit are not asked again when a newer list waits, nor when a single term is left", () => {
    const { stream, socket } = streaming(["Priya Raman", "Tomas Lindqvist"])
    stream.updateKeyterms(["billing migration"])
    socket.deliver(notConfigured("CONFIGURE_KEYTERM_LIMIT_EXCEEDED"))
    socket.deliver(notConfigured("CONFIGURE_KEYTERM_LIMIT_EXCEEDED"))

    expect(asked(socket)).toEqual([["Priya Raman", "Tomas Lindqvist"], ["billing migration"]])
  })

  test("refused for another reason stay as they were, and the next change is asked as usual", () => {
    const { stream, socket } = streaming(["Priya Raman", "Tomas Lindqvist"])
    socket.deliver(notConfigured("CONFIGURE_INTERNAL_ERROR"))
    const askedAfterTheRefusal = asked(socket)
    stream.updateKeyterms(["billing migration"])

    expect(askedAfterTheRefusal).toEqual([["Priya Raman", "Tomas Lindqvist"]])
    expect(asked(socket)).toEqual([["Priya Raman", "Tomas Lindqvist"], ["billing migration"]])
  })
})

describe("a Deepgram stream whose provider could not read a message", () => {
  test("takes the provider's Error as a message it knows: the stream stays open and goes on hearing", () => {
    const { stream, socket, heard } = streaming()
    socket.deliver(SCHEMA_ERROR)
    socket.deliver(results(WHO_OWNS, "interim"))

    expect(stream.counts()).toEqual({ droppedSamples: 0, skippedMessages: 0 })
    expect(socket.state).toBe("open")
    expect(heard).toEqual([["partial", segment(WHO_OWNS)]])
  })

  test("lets the next change of key terms go once an Error answered the one before", () => {
    const { stream, socket } = streaming(["Priya Raman"])
    socket.deliver(SCHEMA_ERROR)
    stream.updateKeyterms(["billing migration"])

    expect(asked(socket)).toEqual([["Priya Raman"], ["billing migration"]])
  })

  test("sends the list that waited, and never asks the refused one again, whole or cut to its first half", () => {
    const { stream, socket } = streaming(["Priya Raman", "Tomas Lindqvist"])
    stream.updateKeyterms(["billing migration", "PLAT-2291"])
    const askedAtFirst = asked(socket)
    socket.deliver(SCHEMA_ERROR)
    const askedAfterOneError = asked(socket)
    socket.deliver(SCHEMA_ERROR)

    expect(askedAtFirst).toEqual([["Priya Raman", "Tomas Lindqvist"]])
    expect(askedAfterOneError).toEqual([
      ["Priya Raman", "Tomas Lindqvist"],
      ["billing migration", "PLAT-2291"]
    ])
    // Nothing waits at the second Error, which is when a list over the provider's limit is cut and asked again.
    expect(asked(socket)).toEqual(askedAfterOneError)
  })

  test("says in the log that the provider refused a message, and none of its words", () => {
    const { platform, socket } = streaming(["Priya Raman"])
    socket.deliver(SCHEMA_ERROR)
    socket.deliver(SCHEMA_ERROR)

    expect(platform.logger.records.filter((record) => record.event === "provider_error")).toEqual([
      { level: "warn", scope: "stt", event: "provider_error", fields: { provider: "deepgram", configuring: true } },
      { level: "warn", scope: "stt", event: "provider_error", fields: { provider: "deepgram", configuring: false } }
    ])
    platform.logger.assertNoContent(["Priya Raman", "SchemaError", "deserialize"])
  })
})

// A list the provider refuses leaves a stream listening for none of it, which nothing but the log shows.
describe("what Deepgram makes of a change of key terms", () => {
  test("is logged when it takes them: how many terms, and none of them", () => {
    const { platform, socket } = streaming(["Priya Raman", "billing migration"])
    socket.deliver(configured(["Priya Raman", "billing migration"]))

    expect(platform.logger.records).toEqual([
      { level: "info", scope: "stt", event: "keyterms_taken", fields: { provider: "deepgram", terms: 2 } }
    ])
    platform.logger.assertNoContent(["Priya Raman", "billing migration"])
  })

  test.each([
    ["CONFIGURE_KEYTERM_LIMIT_EXCEEDED", "CONFIGURE_KEYTERM_LIMIT_EXCEEDED"],
    ["CONFIGURE_KEYTERMS_NOT_SUPPORTED", "CONFIGURE_KEYTERMS_NOT_SUPPORTED"],
    ["CONFIGURE_ALREADY_PENDING", "CONFIGURE_ALREADY_PENDING"],
    ["CONFIGURE_INTERNAL_ERROR", "CONFIGURE_INTERNAL_ERROR"],
    ["Priya Raman is not a term we take", "other"]
  ])("is logged when it refuses them with %s, as %s: by a code of the provider's own list, or as another", (code, logged) => {
    const { platform, socket } = streaming(["Priya Raman"])
    socket.deliver(notConfigured(code))

    expect(platform.logger.records).toEqual([
      { level: "warn", scope: "stt", event: "keyterms_refused", fields: { provider: "deepgram", terms: 1, code: logged } }
    ])
    platform.logger.assertNoContent(["Priya Raman"])
  })

  test("is logged for a list cut to its half by that list's own count", () => {
    const terms = Array.from({ length: 9 }, (_value, index) => `a long made-up name ${index}`)
    const { platform, socket } = streaming(terms)
    socket.deliver(notConfigured("CONFIGURE_KEYTERM_LIMIT_EXCEEDED"))
    socket.deliver(configured(terms.slice(0, 4)))

    expect(platform.logger.records).toEqual([
      {
        level: "warn",
        scope: "stt",
        event: "keyterms_refused",
        fields: { provider: "deepgram", terms: 9, code: "CONFIGURE_KEYTERM_LIMIT_EXCEEDED" }
      },
      { level: "info", scope: "stt", event: "keyterms_taken", fields: { provider: "deepgram", terms: 4 } }
    ])
  })

  test("is not logged for an answer that no change awaited, nor for an Error, which keeps a line of its own", () => {
    const { platform, socket } = streaming(["Priya Raman"])
    socket.deliver(SCHEMA_ERROR)
    socket.deliver(configured(["Priya Raman"]))

    expect(platform.logger.records).toEqual([
      { level: "warn", scope: "stt", event: "provider_error", fields: { provider: "deepgram", configuring: true } }
    ])
  })
})

describe("finishing a Deepgram stream", () => {
  test("sends the audio that still waited, then CloseStream, hears the last words and closes when the provider sums up", async () => {
    const { stream, socket, heard } = streaming()
    stream.send(audio(0, 320))
    stream.send(audio(320, 100))
    const finished = stream.finish()
    const heardInsideTheCall = [...heard]
    socket.deliver(results(WHO_OWNS, "final"))
    const overBeforeTheSummary = await hasSettled(finished)
    socket.deliver(METADATA)
    await finished

    expect(audioOf(socket)).toEqual([Array.from(audio(0, 320)), Array.from(audio(320, 100))])
    expect(kindsOf(socket)).toEqual(["audio", "audio", "text"])
    expect(textsOf(socket)).toEqual([{ type: "CloseStream" }])
    expect(heardInsideTheCall).toEqual([])
    // Whoever waits on the finish waits for the last words: over before the provider is done, it would lose them.
    expect(overBeforeTheSummary).toBe(false)
    expect(heard).toEqual([["final", segment(WHO_OWNS)], ["closed"]])
    expect(socket.state).toBe("closed")
  })

  test("ends when the provider closes the connection, whatever it closes it with", async () => {
    const { stream, socket, heard } = streaming()
    const finished = stream.finish()
    const overBeforeTheClose = await hasSettled(finished)
    socket.peerClose(1011, "NET-0000")
    await finished

    expect(overBeforeTheClose).toBe(false)
    expect(heard).toEqual([["closed"]])
  })

  test("ends without an error when the connection drops meanwhile", async () => {
    const { stream, socket, heard } = streaming()
    const finished = stream.finish()
    socket.fail(new Error("the line dropped"))
    await finished

    expect(heard).toEqual([["closed"]])
  })

  test("waits five seconds for the provider's last words and no longer", async () => {
    const { stream, socket, heard, clock } = streaming()
    const finished = stream.finish()
    clock.advance(4_999)
    const justBefore = { heard: [...heard], socket: socket.state, over: await hasSettled(finished) }
    clock.advance(1)

    expect(justBefore).toEqual({ heard: [], socket: "open", over: false })
    expect(await hasSettled(finished)).toBe(true)
    expect(heard).toEqual([["closed"]])
    expect(socket.state).toBe("closed")
  })

  test("before the connection is up, sends everything once it is: the key terms, the audio, then CloseStream", async () => {
    const { stream, socket, heard } = connecting({ keyterms: ["Priya Raman"] })
    stream.send(audio(0, 2_000))
    const finished = stream.finish()
    stream.send(audio(2_000, 320))
    socket.open()
    socket.deliver(METADATA)
    await finished

    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_600)), Array.from(audio(1_600, 400))])
    expect(textsOf(socket)).toEqual([{ type: "Configure", keyterms: ["Priya Raman"] }, { type: "CloseStream" }])
    expect(kindsOf(socket)).toEqual(["text", "audio", "audio", "text"])
    expect(heard).toEqual([["closed"]])
  })

  test("on a connection that never comes up ends after the same five seconds", async () => {
    const { stream, socket, heard, clock } = connecting()
    const finished = stream.finish()
    clock.advance(5_000)
    await finished

    expect(heard).toEqual([["closed"]])
    expect(socket.state).toBe("closed")
  })

  test("sends no key terms after CloseStream, whatever the provider answers then", async () => {
    const { stream, socket } = streaming(["Priya Raman"])
    stream.updateKeyterms(["Tomas Lindqvist"])
    void stream.finish()
    stream.updateKeyterms(["billing migration"])
    socket.deliver(configured(["Priya Raman"]))

    expect(textsOf(socket)).toEqual([{ type: "Configure", keyterms: ["Priya Raman"] }, { type: "CloseStream" }])
  })

  test("twice is one finish, and after the end it resolves at once", async () => {
    const { stream, socket, heard, clock } = streaming()
    const first = stream.finish()
    const second = stream.finish()
    const waitsWhileItFinishes = clock.pendingTimers
    socket.deliver(METADATA)
    await Promise.all([first, second])
    await stream.finish()

    expect(textsOf(socket)).toEqual([{ type: "CloseStream" }])
    expect(heard).toEqual([["closed"]])
    expect([waitsWhileItFinishes, clock.pendingTimers]).toEqual([1, 0])
  })
})

describe("aborting a Deepgram stream", () => {
  test("tells the provider the stream is over and closes at once; the listener hears closed once the call has returned", async () => {
    const { stream, socket, heard } = streaming()
    stream.send(audio(0, 100))
    const closes: number[] = []
    socket.onClose((code) => closes.push(code))
    stream.abort()
    const insideTheCall = { heard: [...heard], state: socket.state }
    await settle()

    expect(insideTheCall).toEqual({ heard: [], state: "closed" })
    expect(closes).toEqual([1000])
    expect(socket.sent).toEqual([JSON.stringify({ type: "CloseStream" })])
    expect(heard).toEqual([["closed"]])
  })

  test("before the connection is up closes it with nothing sent", async () => {
    const { stream, socket, heard } = connecting({ keyterms: ["Priya Raman"] })
    stream.send(audio(0, 1_600))
    stream.abort()
    await settle()

    expect([socket.state, socket.sent]).toEqual(["closed", []])
    expect(heard).toEqual([["closed"]])
  })

  test("from inside the listener's own call ends it there: no turn end follows the line that prompted it", async () => {
    const platform = createTestPlatform({ allowList: createAllowList([HOST]) })
    const { sockets, clock, logger } = platform
    const provider = createDeepgramProvider({ sockets, clock, logger, apiKey: KEY })
    const { listener, heard } = listening()
    const stream = provider.open({ keyterms: [], listener: { ...listener, final: () => stream.abort() } })
    const socket = platform.sockets.last()
    socket.open()
    socket.deliver(results(WHO_OWNS, "final at a pause"))
    await settle()

    expect(heard).toEqual([["closed"]])
  })

  test("leaves a stream that does nothing more: no audio, no key terms, no keep-alive, no second closed", async () => {
    const { stream, socket, heard, clock } = streaming()
    stream.abort()
    stream.send(audio(0, 1_600))
    stream.updateKeyterms(["Priya Raman"])
    stream.abort()
    await stream.finish()
    await settle()
    clock.advance(60_000)

    expect(socket.sent).toEqual([JSON.stringify({ type: "CloseStream" })])
    expect(heard).toEqual([["closed"]])
  })
})

describe("the keep-alive of a Deepgram stream", () => {
  test("is a KeepAlive message every three seconds while no audio flows, and nothing while it does", () => {
    const { stream, socket, clock } = streaming()
    clock.advance(3_000)
    const afterThreeSilentSeconds = textsOf(socket)
    stream.send(audio(0, 320))
    clock.advance(3_000)
    const afterThreeSecondsWithAudio = textsOf(socket)
    clock.advance(3_000)
    clock.advance(2_999)

    expect(afterThreeSilentSeconds).toEqual([{ type: "KeepAlive" }])
    expect(afterThreeSecondsWithAudio).toEqual([{ type: "KeepAlive" }])
    expect(textsOf(socket)).toEqual([{ type: "KeepAlive" }, { type: "KeepAlive" }])
  })

  test("leaves a stream silent for six seconds at most after its last audio, of the ten the provider allows", () => {
    const { stream, socket, clock } = streaming()
    clock.advance(3_000)
    stream.send(audio(0, 320))
    clock.advance(5_999)
    const saidBeforeSixSeconds = textsOf(socket).length
    clock.advance(1)

    expect(saidBeforeSixSeconds).toBe(1)
    expect(textsOf(socket)).toEqual([{ type: "KeepAlive" }, { type: "KeepAlive" }])
  })

  test("does not start before the connection is up, and stops when the stream is finished", () => {
    const { stream, socket, clock } = connecting()
    clock.advance(9_000)
    socket.open()
    void stream.finish()
    clock.advance(4_000)

    expect(textsOf(socket)).toEqual([{ type: "CloseStream" }])
  })

  test("stops with the stream, however it ends: no timer is left behind", async () => {
    const finished = streaming()
    const finishing = finished.stream.finish()
    const pendingWhileItWaits = finished.clock.pendingTimers
    finished.socket.deliver(METADATA)
    await finishing
    const aborted = streaming()
    const pendingWhileItStreams = aborted.clock.pendingTimers
    aborted.stream.abort()
    const failed = streaming()
    failed.socket.peerClose(1011, "NET-0001")
    const refused = connecting()
    refused.socket.refuse(401)

    expect([pendingWhileItStreams, pendingWhileItWaits]).toEqual([1, 1])
    expect([finished, aborted, failed, refused].map((bench) => bench.clock.pendingTimers)).toEqual([0, 0, 0, 0])
  })
})

describe("a Deepgram stream that the owner did not end", () => {
  test.each([
    ["a key the provider does not know", 401, "auth"],
    ["an account out of credits", 402, "auth"],
    ["a key with no access to the model", 403, "auth"],
    ["too many streams at once", 429, "rate_limited"],
    ["a request the provider cannot read", 400, "bad_request"],
    ["a failure on the provider's side", 503, "unavailable"]
  ])("%s, told by HTTP %i in place of the handshake, is closed as %s", (_label, status, failure) => {
    const { socket, heard } = connecting({ keyterms: ["Priya Raman"] })
    socket.refuse(status)

    expect(heard).toEqual([["closed", { failure, code: status, message: `deepgram speech-to-text failed: ${failure} (${status})` }]])
  })

  test.each([
    ["audio the provider cannot read", 1008, "DATA-0000", "bad_request"],
    ["the provider sending nothing in time", 1011, "NET-0000", "unavailable"],
    ["the provider hearing nothing in time", 1011, "NET-0001", "unavailable"],
    ["no audio within the provider's wait", 1011, "NET-0002", "unavailable"],
    ["an end the owner never asked for", 1000, "", "unavailable"]
  ])("%s, told by the close, is closed as %s", (_label, code, reason, failure) => {
    const { socket, heard } = streaming()
    socket.peerClose(code, reason)

    expect(heard).toEqual([["closed", { failure, code, message: `deepgram speech-to-text failed: ${failure} (${code})` }]])
  })

  test("a summary the owner never asked for ends nothing by itself: the close that follows it is the failure", () => {
    const { socket, heard } = streaming()
    socket.deliver(METADATA)
    const heardAfterTheMessage = [...heard]
    socket.peerClose(1000)

    expect(heardAfterTheMessage).toEqual([])
    expect(heard).toEqual([
      ["closed", { failure: "unavailable", code: 1000, message: "deepgram speech-to-text failed: unavailable (1000)" }]
    ])
  })

  test("a connection that drops is closed as unavailable, with no code, whether or not it had come up", () => {
    const up = streaming()
    up.socket.fail(new Error("the line dropped"))
    const never = connecting()
    never.socket.fail(new Error("no route to the host"))

    const unavailable = ["closed", { failure: "unavailable", code: undefined, message: "deepgram speech-to-text failed: unavailable" }]
    expect(up.heard).toEqual([unavailable])
    expect(never.heard).toEqual([unavailable])
  })

  test("hears closed once and nothing after it, and does nothing more", async () => {
    const { stream, socket, heard, clock } = streaming()
    socket.peerClose(1011, "NET-0001")
    stream.send(audio(0, 1_600))
    stream.updateKeyterms(["Priya Raman"])
    stream.abort()
    await stream.finish()
    await settle()
    clock.advance(60_000)

    expect(heard).toHaveLength(1)
    expect(socket.sent).toEqual([])
  })

  test("leaves in the log what it lost on its way, as counts, and nothing else: no key, nothing said and no key term", () => {
    const { platform, stream, socket } = streaming(["Priya Raman"])
    stream.updateKeyterms(["billing migration"])
    socket.deliver(results(WHO_OWNS, "final at a pause"))
    socket.deliver("Who owns the billing migration?")
    const whileItIsOpen = [...platform.logger.records]
    socket.peerClose(1008, "DATA-0000")

    expect(whileItIsOpen).toEqual([])
    expect(platform.logger.records).toEqual([
      { level: "info", scope: "stt", event: "stream_closed", fields: { provider: "deepgram", droppedSamples: 0, skippedMessages: 1 } }
    ])
  })
})

// A provider that takes the connection and the audio and never says a word would be sent a whole meeting for nothing.
describe("a Deepgram stream whose provider says nothing", () => {
  const UNAVAILABLE = ["closed", { failure: "unavailable", code: undefined, message: "deepgram speech-to-text failed: unavailable" }]

  test("has failed as unavailable once it was sent five seconds of audio, over five seconds, and no message came", async () => {
    const { stream, socket, heard, clock } = streaming()

    // Each frame is sent as it comes, so the frame that begins five seconds after the first is the one that settles it.
    speak(stream, clock, 0, 5_000)
    const beforeFiveSeconds = { heard: [...heard], state: socket.state }
    speak(stream, clock, 5_000, 5_020)
    const insideTheCalls = [...heard]
    await settle()

    expect(beforeFiveSeconds).toEqual({ heard: [], state: "open" })
    expect(insideTheCalls).toEqual([])
    expect(heard).toEqual([UNAVAILABLE])
    expect(socket.state).toBe("closed")
    expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "CloseStream" }))
    expect(clock.pendingTimers).toBe(0)
  })

  test("is left alone however long it is sent audio, once the provider has said anything: of silence it says that it heard no words", () => {
    const { stream, socket, heard, clock } = streaming()
    speak(stream, clock, 0, 1_000)
    socket.deliver(results(SILENCE, "interim"))

    speak(stream, clock, 1_000, 60_000)

    expect([socket.state, heard]).toEqual(["open", []])
  })

  test("has failed all the same when every message that came was one it does not expect", async () => {
    const { stream, socket, heard, clock } = streaming()
    socket.deliver(JSON.stringify({ type: "SpeechStarted", channel: [0, 1], timestamp: 1.2 }))

    speak(stream, clock, 0, 5_200)
    await settle()

    expect(heard).toEqual([UNAVAILABLE])
    expect(stream.counts()).toEqual({ droppedSamples: 0, skippedMessages: 1 })
  })
})
