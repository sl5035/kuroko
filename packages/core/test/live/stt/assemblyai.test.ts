import { describe, expect, test } from "vitest"
import { createAssemblyAiProvider } from "../../../src/live/stt/assemblyai"
import { createAllowList, HostNotAllowedError } from "../../../src/platform/http"
import { createTestPlatform, type ScriptedSocket } from "../../../src/testing/index"
import { CountingClock } from "../../platform/support"
import { audio, audioOf, hasSettled, kindsOf, listening, settle, speak, textsOf } from "./support"

// Every message the provider sends in these tests is written the way its streaming documentation showed it on 2026-12-04,
// and the end of a session for inactivity the way it did on 2026-12-05.
const KEY = "made-up-assemblyai-key-5f2a9c"
const HOST = "streaming.assemblyai.com"
const BEGIN = JSON.stringify({
  type: "Begin",
  id: "3f6c1a52-8e4b-4d7a-9c2e-5b1d0a7e9f31",
  expires_at: 1796432400,
  configuration: {
    model: "assemblyai-stt-3-7-realtime",
    mode: "balanced",
    api_version: "2025-05-12",
    speaker_labels: false,
    redact_pii: false,
    filter_profanity: false,
    domain: null,
    voice_focus: null
  }
})
const SPEECH_STARTED = JSON.stringify({ type: "SpeechStarted", timestamp: 1200, confidence: 0.98 })
const TERMINATION = JSON.stringify({ type: "Termination", audio_duration_seconds: 13, session_duration_seconds: 14 })
const HEARTBEAT = JSON.stringify({
  type: "Heartbeat",
  total_audio_received_ms: 45000,
  total_duration_ms: 45205,
  realtime_factor: 0.9964,
  max_speech_probability: 0.999954
})

type Word = [text: string, startMs: number, endMs: number]

const WHO_OWNS: Word[] = [
  ["Who", 1200, 1420],
  ["owns", 1460, 1810],
  ["the", 1850, 1960],
  ["billing", 2000, 2470],
  ["migration?", 2510, 3180]
]

/** A Turn message; `formatted` is given where the provider's pages differ on what a turn in progress carries. */
function turn(transcript: string, words: Word[], endOfTurn: boolean, formatted = endOfTurn): string {
  return JSON.stringify({
    turn_order: 0,
    turn_is_formatted: formatted,
    end_of_turn: endOfTurn,
    transcript,
    end_of_turn_confidence: endOfTurn ? 1 : 0,
    words: words.map(([text, start, end]) => ({ start, end, text, confidence: 0.97, word_is_final: endOfTurn })),
    utterance: endOfTurn ? transcript : "",
    type: "Turn"
  })
}

function failing(code: number, text: string): string {
  return JSON.stringify({ type: "Error", error_code: code, error: text })
}

/** What the listener should hear for a turn: its words at the provider's times, moved by `laterMs`. */
function segment(text: string, words: Word[], laterMs = 0) {
  const timed = words.map(([word, start, end]) => ({ text: word, startMs: start + laterMs, endMs: end + laterMs }))
  return { text, startMs: timed[0]?.startMs, endMs: timed.at(-1)?.endMs, words: timed }
}

/** A stream that has been asked for, on a connection that is not up yet. */
function connecting(options: { keyterms?: string[]; url?: string; hosts?: string[] } = {}) {
  const clock = new CountingClock()
  const platform = createTestPlatform({ allowList: createAllowList(options.hosts ?? [HOST]), clock })
  const provider = createAssemblyAiProvider({ sockets: platform.sockets, clock, logger: platform.logger, apiKey: KEY, url: options.url })
  const { listener, heard } = listening()
  const stream = provider.open({ keyterms: options.keyterms ?? [], listener })
  return { platform, clock, provider, stream, socket: platform.sockets.last(), heard }
}

/** A stream whose connection is up and whose session has begun. */
function streaming(keyterms?: string[]) {
  const bench = connecting({ keyterms })
  bench.socket.open()
  bench.socket.deliver(BEGIN)
  return bench
}

describe("the AssemblyAI provider", () => {
  test("says which provider it is, and that one of its streams lives three hours at most", () => {
    const { provider } = connecting()

    expect([provider.name, provider.maxStreamMs]).toEqual(["assemblyai", 3 * 60 * 60 * 1000])
  })
})

describe("the connection an AssemblyAI stream asks for", () => {
  test("is the provider's streaming address, with the note-taking model, the audio as it will be sent, and an end for a session gone quiet", () => {
    const url = new URL(connecting().socket.url)

    expect(`${url.origin}${url.pathname}`).toBe("wss://streaming.assemblyai.com/v3/ws")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      speech_model: "assemblyai-stt-3-7-realtime",
      sample_rate: "16000",
      encoding: "pcm_s16le",
      // In seconds. Left out, the provider keeps and bills a session nobody ends until its three-hour limit.
      inactivity_timeout: "30",
      language_codes: '["en"]'
    })
  })

  // The provider ignores a parameter it does not know, and no message of its repeats this one: a slip here would show nowhere else.
  test("tells the provider that the meeting is in English, as a list of the one language", () => {
    const bare = new URL(connecting().socket.url)
    const withKeyterms = new URL(connecting({ keyterms: ["Priya Raman"] }).socket.url)

    expect(JSON.parse(bare.searchParams.get("language_codes") ?? "null")).toEqual(["en"])
    expect(JSON.parse(withKeyterms.searchParams.get("language_codes") ?? "null")).toEqual(["en"])
  })

  // A list of names can outgrow what an address may hold, and a handshake refused for that fails each stream opened in its place.
  test("carries no key term, whatever the stream was opened with", () => {
    const url = new URL(connecting({ keyterms: ["Priya Raman", "billing migration", "PLAT-2291"] }).socket.url)

    expect(url.searchParams.has("keyterms_prompt")).toBe(false)
    expect(url.href).not.toContain("Priya")
  })

  test("carries the key in the Authorization header, bare, and nowhere else", () => {
    const { platform, stream, socket, heard } = streaming(["Priya Raman"])
    stream.send(audio(0, 1_600))
    stream.updateKeyterms(["billing migration"])
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))
    socket.deliver(failing(1008, "Unauthorized Connection: Invalid API key"))

    expect(socket.options).toEqual({ headers: { Authorization: KEY } })
    expect(socket.url).not.toContain(KEY)
    expect(JSON.stringify(textsOf(socket))).not.toContain(KEY)
    expect(JSON.stringify(heard)).not.toContain(KEY)
    platform.logger.assertNoContent([KEY])
  })

  test("goes to an address given in place of the provider's own, with the same parameters and the same header", () => {
    const { socket } = connecting({ url: "ws://localhost:8787/relay", hosts: ["localhost:8787"], keyterms: ["Priya Raman"] })
    const url = new URL(socket.url)

    expect(`${url.origin}${url.pathname}`).toBe("ws://localhost:8787/relay")
    expect([...url.searchParams.keys()]).toEqual(["speech_model", "sample_rate", "encoding", "inactivity_timeout", "language_codes"])
    expect(socket.options).toEqual({ headers: { Authorization: KEY } })
  })

  test("is refused before anything is sent while the provider's host is not on the allow-list", () => {
    const platform = createTestPlatform()
    const { sockets, clock, logger } = platform
    const provider = createAssemblyAiProvider({ sockets, clock, logger, apiKey: KEY })

    expect(() => provider.open({ keyterms: ["Priya Raman"], listener: listening().listener })).toThrow(HostNotAllowedError)
    expect(platform.sockets.sockets).toEqual([])
    expect(platform.logger.records).toEqual([{ level: "warn", scope: "ws", event: "refused", fields: { host: HOST } }])
  })
})

describe("an AssemblyAI stream the provider takes", () => {
  /** A stream asked for with a listener of its own, which notes only that it was told the provider took it, and that it closed. */
  function taking() {
    const platform = createTestPlatform({ allowList: createAllowList([HOST]) })
    const { sockets, clock, logger } = platform
    const told: string[] = []
    const listener = { ...listening().listener, accepted: () => void told.push("accepted"), closed: () => void told.push("closed") }
    createAssemblyAiProvider({ sockets, clock, logger, apiKey: KEY }).open({ keyterms: [], listener })
    return { socket: platform.sockets.last(), told }
  }

  // The connection opens before the provider has read the key: it refuses a key in a message, and says Begin to one it takes.
  test("tells its owner so at the provider's Begin, and not when the connection opens", () => {
    const { socket, told } = taking()
    socket.open()
    const whenOpen = [...told]
    socket.deliver(BEGIN)

    expect(whenOpen).toEqual([])
    expect(told).toEqual(["accepted"])
  })

  test("tells its owner so once, though the provider should say Begin again", () => {
    const { socket, told } = taking()
    socket.open()
    socket.deliver(BEGIN)
    socket.deliver(BEGIN)

    expect(told).toEqual(["accepted"])
  })

  test.each([
    ["in an Error message", (socket: ScriptedSocket) => socket.deliver(failing(1008, "Unauthorized Connection: Invalid API key"))],
    ["by the close alone", (socket: ScriptedSocket) => socket.peerClose(1008, "Unauthorized Connection: Invalid API key")]
  ])("tells its owner nothing of it for a key the provider refused %s, only that it closed", (_label, refuse) => {
    const { socket, told } = taking()
    socket.open()
    refuse(socket)

    expect(told).toEqual(["closed"])
  })
})

describe("the audio an AssemblyAI stream sends", () => {
  test("goes in messages of 50 to 100 ms: 20 ms frames are joined, every sample once and in order", () => {
    const { stream, socket } = streaming()
    for (let frame = 0; frame < 7; frame++) stream.send(audio(frame * 320, 320))

    expect(audioOf(socket).map((message) => message.length)).toEqual([960, 960])
    expect(audioOf(socket).flat()).toEqual(Array.from(audio(0, 1_920)))
    expect(kindsOf(socket)).toEqual(["audio", "audio"])
  })

  test("waits until 50 ms of it have come: a sample short of that, nothing is sent", () => {
    const { stream, socket } = streaming()
    stream.send(audio(0, 799))
    const sentBefore = audioOf(socket).length
    stream.send(audio(799, 1))

    expect(sentBefore).toBe(0)
    expect(audioOf(socket)).toEqual([Array.from(audio(0, 800))])
  })

  test("is cut into messages of 100 ms at most when a long stretch comes at once, and what is under 50 ms waits", () => {
    const { stream, socket } = streaming()
    stream.send(audio(0, 4_000))
    stream.send(audio(4_000, 2_000))

    expect(audioOf(socket).map((message) => message.length)).toEqual([1_600, 1_600, 800, 1_600])
    expect(audioOf(socket).flat()).toEqual(Array.from(audio(0, 5_600)))
  })

  test("waits while the connection is not up, and is sent in order once it is", () => {
    const { stream, socket } = connecting()
    stream.send(audio(0, 320))
    stream.send(audio(320, 320))
    stream.send(audio(640, 500))
    const sentBefore = socket.sent.length
    socket.open()
    stream.send(audio(1_140, 800))

    expect(sentBefore).toBe(0)
    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_140)), Array.from(audio(1_140, 800))])
  })

  test("is a copy: a caller that uses its buffer again changes nothing that waits", () => {
    const { stream, socket } = connecting()
    const buffer = audio(0, 800)
    stream.send(buffer)
    buffer.fill(7)
    socket.open()

    expect(audioOf(socket)).toEqual([Array.from(audio(0, 800))])
  })

  test("waits five seconds at most: the oldest is dropped and counted, and every time is moved by what was dropped", () => {
    const { stream, socket, heard } = connecting()
    for (let frame = 0; frame < 300; frame++) stream.send(audio(frame * 320, 320))
    socket.open()
    socket.deliver(BEGIN)
    socket.deliver(turn("Who owns the", WHO_OWNS.slice(0, 3), false))
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))

    expect(audioOf(socket).flat()).toEqual(Array.from(audio(16_000, 80_000)))
    expect(stream.counts()).toEqual({ droppedSamples: 16_000, skippedMessages: 0 })
    expect(heard).toEqual([
      ["dropped", 16_000],
      ["partial", segment("Who owns the", WHO_OWNS.slice(0, 3), 1_000)],
      ["final", segment("Who owns the billing migration?", WHO_OWNS, 1_000)],
      ["turnEnd", 4_180]
    ])
  })
})

// The session is opened to end after 30 seconds in which the provider is sent nothing: a Mac that sleeps or loses its
// network ends no session, and one that is not ended is billed until the provider's limit of three hours.
describe("the keep-alive of an AssemblyAI stream", () => {
  test("is a KeepAlive message every ten seconds while no audio flows, and nothing while it does", () => {
    const { stream, socket, clock } = streaming()
    clock.advance(10_000)
    const afterTenSilentSeconds = textsOf(socket)
    stream.send(audio(0, 1_600))
    clock.advance(10_000)
    const afterTenSecondsWithAudio = textsOf(socket)
    clock.advance(10_000)
    clock.advance(9_999)

    expect(afterTenSilentSeconds).toEqual([{ type: "KeepAlive" }])
    expect(afterTenSecondsWithAudio).toEqual([{ type: "KeepAlive" }])
    expect(textsOf(socket)).toEqual([{ type: "KeepAlive" }, { type: "KeepAlive" }])
  })

  test("leaves a stream silent for twenty seconds at most after its last audio, of the thirty the provider is asked to allow", () => {
    const { stream, socket, clock } = streaming()
    clock.advance(10_000)
    stream.send(audio(0, 1_600))
    clock.advance(19_999)
    const saidBeforeTwentySeconds = textsOf(socket).length
    clock.advance(1)

    expect(saidBeforeTwentySeconds).toBe(1)
    expect(textsOf(socket)).toEqual([{ type: "KeepAlive" }, { type: "KeepAlive" }])
  })

  test("keeps a stream open for as long as its owner leaves it open, however long no audio flows", () => {
    const { socket, clock, heard } = streaming()
    clock.advance(3 * 60 * 60 * 1000)

    expect(textsOf(socket)).toHaveLength(1_080)
    expect(new Set(socket.sent)).toEqual(new Set([JSON.stringify({ type: "KeepAlive" })]))
    expect([socket.state, heard]).toEqual(["open", []])
  })

  test("does not start before the connection is up, and stops when the stream is finished", () => {
    const { stream, socket, clock } = connecting()
    clock.advance(30_000)
    socket.open()
    void stream.finish()
    clock.advance(4_000)

    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
  })

  test("stops with the stream, however it ends: no timer is left behind", async () => {
    const finished = streaming()
    const finishing = finished.stream.finish()
    const pendingWhileItWaits = finished.clock.pendingTimers
    finished.socket.deliver(TERMINATION)
    await finishing
    const aborted = streaming()
    const pendingWhileItStreams = aborted.clock.pendingTimers
    aborted.stream.abort()
    const failed = streaming()
    failed.socket.peerClose(1011, "Error authenticating connection")
    const refused = connecting()
    refused.socket.refuse(401)

    expect([pendingWhileItStreams, pendingWhileItWaits]).toEqual([1, 1])
    expect([finished, aborted, failed, refused].map((bench) => bench.clock.pendingTimers)).toEqual([0, 0, 0, 0])
  })
})

describe("what an AssemblyAI stream hears", () => {
  test("a turn in progress is a partial call: the words so far, at the provider's own times", () => {
    const { socket, heard } = streaming()
    socket.deliver(SPEECH_STARTED)
    socket.deliver(turn("Who owns", WHO_OWNS.slice(0, 2), false))
    socket.deliver(turn("Who owns the billing", WHO_OWNS.slice(0, 4), false, true))

    expect(heard).toEqual([
      ["partial", segment("Who owns", WHO_OWNS.slice(0, 2))],
      ["partial", segment("Who owns the billing", WHO_OWNS.slice(0, 4))]
    ])
  })

  test("the end of a turn is a final call with its words and times, then a turn end where its last word ended", () => {
    const { socket, heard } = streaming()
    socket.deliver(SPEECH_STARTED)
    socket.deliver(turn("Who owns the billing", WHO_OWNS.slice(0, 4), false))
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))

    expect(heard.slice(1)).toEqual([
      [
        "final",
        {
          text: "Who owns the billing migration?",
          startMs: 1200,
          endMs: 3180,
          words: [
            { text: "Who", startMs: 1200, endMs: 1420 },
            { text: "owns", startMs: 1460, endMs: 1810 },
            { text: "the", startMs: 1850, endMs: 1960 },
            { text: "billing", startMs: 2000, endMs: 2470 },
            { text: "migration?", startMs: 2510, endMs: 3180 }
          ]
        }
      ],
      ["turnEnd", 3180]
    ])
  })

  test("a turn that noise opened and that ends with nothing said is ignored, as the provider says to", () => {
    const { stream, socket, heard } = streaming()
    socket.deliver(SPEECH_STARTED)
    socket.deliver(turn("", [], true))

    expect(heard).toEqual([])
    expect(stream.counts().skippedMessages).toBe(0)
  })

  test.each([
    ["text that is not JSON", "Who owns the billing migration?"],
    ["JSON that is no message", "[]"],
    ["a message of a kind it never asked for", HEARTBEAT],
    ["a turn without its words", JSON.stringify({ type: "Turn", turn_order: 0, end_of_turn: true, transcript: "Who owns it?" })],
    ["bytes", Uint8Array.from([1, 2, 3, 4])]
  ])("skips %s and counts it, and goes on hearing", (_label, unreadable) => {
    const { stream, socket, heard } = streaming()
    const countsAtFirst = stream.counts()
    socket.deliver(unreadable)
    socket.deliver(unreadable)
    socket.deliver(turn("Who owns", WHO_OWNS.slice(0, 2), false))

    expect(heard).toEqual([["partial", segment("Who owns", WHO_OWNS.slice(0, 2))]])
    expect([countsAtFirst, stream.counts()]).toEqual([
      { droppedSamples: 0, skippedMessages: 0 },
      { droppedSamples: 0, skippedMessages: 2 }
    ])
    expect(socket.state).toBe("open")
  })
})

describe("the key terms of an AssemblyAI stream", () => {
  test("are sent in an UpdateConfiguration message once the session has begun, and not before", () => {
    const { stream, socket } = connecting({ keyterms: ["Priya Raman", "billing migration", "PLAT-2291"] })
    stream.send(audio(0, 1_600))
    socket.open()
    const sentOnceOpen = kindsOf(socket)
    socket.deliver(BEGIN)

    expect(sentOnceOpen).toEqual(["audio"])
    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_600))])
    expect(kindsOf(socket)).toEqual(["audio", "text"])
    expect(textsOf(socket)).toEqual([{ type: "UpdateConfiguration", keyterms_prompt: ["Priya Raman", "billing migration", "PLAT-2291"] }])
  })

  test("are not mentioned when the stream is opened with none", () => {
    const { socket } = streaming()

    expect(socket.sent).toEqual([])
  })

  test("are the first hundred of fifty characters or fewer of those the stream was opened with, in the order they were given", () => {
    const tooLong = "x".repeat(51)
    const justFits = "y".repeat(50)
    const terms = Array.from({ length: 103 }, (_value, index) => `term ${index}`)
    const { socket } = streaming([tooLong, justFits, ...terms])

    expect(textsOf(socket)).toEqual([{ type: "UpdateConfiguration", keyterms_prompt: [justFits, ...terms.slice(0, 99)] }])
  })

  test("are replaced mid-stream by an UpdateConfiguration message, and cleared by an empty list", () => {
    const { stream, socket } = streaming(["Priya Raman"])
    stream.updateKeyterms(["Tomas Lindqvist", "billing migration"])
    stream.updateKeyterms([])

    expect(textsOf(socket)).toEqual([
      { type: "UpdateConfiguration", keyterms_prompt: ["Priya Raman"] },
      { type: "UpdateConfiguration", keyterms_prompt: ["Tomas Lindqvist", "billing migration"] },
      { type: "UpdateConfiguration", keyterms_prompt: [] }
    ])
  })

  test("are held to the provider's limits when they are replaced, too", () => {
    const { stream, socket } = streaming()
    const terms = Array.from({ length: 120 }, (_value, index) => `term ${index}`)
    stream.updateKeyterms(["z".repeat(51), ...terms])

    expect(textsOf(socket)).toEqual([{ type: "UpdateConfiguration", keyterms_prompt: terms.slice(0, 100) }])
  })

  test("wait when they are replaced before the session has begun, and the newest are sent once it has", () => {
    const { stream, socket } = connecting({ keyterms: ["Priya Raman"] })
    stream.updateKeyterms(["Tomas Lindqvist"])
    socket.open()
    stream.updateKeyterms(["billing migration"])
    const sentBefore = socket.sent.length
    socket.deliver(BEGIN)

    expect(sentBefore).toBe(0)
    expect(textsOf(socket)).toEqual([{ type: "UpdateConfiguration", keyterms_prompt: ["billing migration"] }])
  })
})

describe("finishing an AssemblyAI stream", () => {
  test("sends the audio that still waited, then Terminate, hears the last words and closes at the provider's Termination", async () => {
    const { stream, socket, heard } = streaming()
    stream.send(audio(0, 1_000))
    stream.send(audio(1_000, 400))
    const finished = stream.finish()
    const heardInsideTheCall = [...heard]
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))
    const overBeforeTermination = await hasSettled(finished)
    socket.deliver(TERMINATION)
    await finished

    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_000)), Array.from(audio(1_000, 400))])
    expect(kindsOf(socket)).toEqual(["audio", "audio", "text"])
    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
    expect(heardInsideTheCall).toEqual([])
    // Whoever waits on the finish waits for the last words: over before the provider is done, it would lose them.
    expect(overBeforeTermination).toBe(false)
    expect(heard).toEqual([["final", segment("Who owns the billing migration?", WHO_OWNS)], ["turnEnd", 3180], ["closed"]])
    expect(socket.state).toBe("closed")
  })

  test("fills what is left with silence up to 20 ms, the least the provider takes in a message", async () => {
    const { stream, socket } = streaming()
    stream.send(audio(1, 100))
    void stream.finish()

    expect(audioOf(socket)).toEqual([[...Array.from(audio(1, 100)), ...new Array<number>(220).fill(0)]])
    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
  })

  test("ends when the provider closes the connection, whatever it closes it with", async () => {
    const { stream, socket, heard } = streaming()
    const finished = stream.finish()
    const overBeforeTheClose = await hasSettled(finished)
    socket.peerClose(1011, "Error authenticating connection")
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

  test("ends without an error when the provider answers with one", async () => {
    const { stream, socket, heard } = streaming()
    const finished = stream.finish()
    socket.deliver(failing(3005, "Session Cancelled: An error occurred"))
    await finished

    expect(heard).toEqual([["closed"]])
    expect(socket.state).toBe("closed")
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

  test("before the connection is up, sends everything once it is: the audio, then Terminate", async () => {
    const { stream, socket, heard } = connecting()
    stream.send(audio(0, 2_000))
    const finished = stream.finish()
    stream.send(audio(2_000, 320))
    socket.open()
    socket.deliver(BEGIN)
    socket.deliver(TERMINATION)
    await finished

    expect(audioOf(socket)).toEqual([Array.from(audio(0, 1_600)), Array.from(audio(1_600, 400))])
    expect(kindsOf(socket)).toEqual(["audio", "audio", "text"])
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

  test("twice is one finish, and after the end it resolves at once", async () => {
    const { stream, socket, heard, clock } = streaming()
    const first = stream.finish()
    const second = stream.finish()
    const waitsWhileItFinishes = clock.pendingTimers
    socket.deliver(TERMINATION)
    await Promise.all([first, second])
    await stream.finish()

    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
    expect(heard).toEqual([["closed"]])
    expect([waitsWhileItFinishes, clock.pendingTimers]).toEqual([1, 0])
  })
})

describe("aborting an AssemblyAI stream", () => {
  test("tells the provider the session is over and closes at once; the listener hears closed once the call has returned", async () => {
    const { stream, socket, heard } = streaming()
    stream.send(audio(0, 400))
    const closes: number[] = []
    socket.onClose((code) => closes.push(code))
    stream.abort()
    const insideTheCall = { heard: [...heard], state: socket.state }
    await settle()

    expect(insideTheCall).toEqual({ heard: [], state: "closed" })
    expect(closes).toEqual([1000])
    expect(socket.sent).toEqual([JSON.stringify({ type: "Terminate" })])
    expect(heard).toEqual([["closed"]])
  })

  test("before the connection is up closes it with nothing sent", async () => {
    const { stream, socket, heard } = connecting()
    stream.send(audio(0, 1_600))
    stream.abort()
    await settle()

    expect([socket.state, socket.sent]).toEqual(["closed", []])
    expect(heard).toEqual([["closed"]])
  })

  test("while it finishes ends it there, and the finish resolves", async () => {
    const { stream, socket, heard, clock } = streaming()
    const finished = stream.finish()
    stream.abort()
    await finished
    clock.advance(5_000)

    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
    expect(heard).toEqual([["closed"]])
  })

  test("from inside the listener's own call ends it there: no turn end follows the line that prompted it", async () => {
    const platform = createTestPlatform({ allowList: createAllowList([HOST]) })
    const { sockets, clock, logger } = platform
    const provider = createAssemblyAiProvider({ sockets, clock, logger, apiKey: KEY })
    const { listener, heard } = listening()
    const stream = provider.open({ keyterms: [], listener: { ...listener, final: () => stream.abort() } })
    const socket = platform.sockets.last()
    socket.open()
    socket.deliver(BEGIN)
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))
    await settle()

    expect(heard).toEqual([["closed"]])
  })

  test("leaves a stream that does nothing more: no audio, no key terms, no second closed", async () => {
    const { stream, socket, heard } = streaming()
    stream.abort()
    stream.send(audio(0, 1_600))
    stream.updateKeyterms(["Priya Raman"])
    stream.abort()
    await stream.finish()
    await settle()

    expect(socket.sent).toEqual([JSON.stringify({ type: "Terminate" })])
    expect(heard).toEqual([["closed"]])
  })
})

describe("an AssemblyAI stream that the owner did not end", () => {
  test.each([
    ["a key the provider does not know", 1008, "Unauthorized Connection: Invalid API key", "auth"],
    ["no key at all", 1008, "Unauthorized Connection: Missing Authorization header", "auth"],
    ["a key that was disabled", 1008, "Unauthorized Connection: API key is disabled", "auth"],
    ["an account out of funds", 1008, "Unauthorized Connection: Insufficient funds", "auth"],
    ["too many new sessions in a minute", 1008, "Unauthorized Connection: Too many concurrent sessions", "rate_limited"],
    ["a message the provider would not take", 3006, "Invalid Message Type: Finalize", "bad_request"],
    ["audio in a message of the wrong length", 3007, "Input duration violation: 12 ms. Expected between 20 and 1000 ms", "bad_request"],
    ["a session past its three hours", 3008, "Session Expired: Maximum session duration exceeded", "unavailable"],
    // Under the code of a message the provider would not take, and no fault of a message: the stream had gone quiet.
    [
      "a session the provider heard nothing from",
      3006,
      "Session terminated due to inactivity: No messages received for 30 seconds",
      "unavailable"
    ],
    ["a failure on the provider's side", 3005, "Session Cancelled: An error occurred", "unavailable"]
  ])("%s, told in an Error message, is closed as %s", (_label, code, text, failure) => {
    const { socket, heard } = streaming()
    socket.deliver(failing(code, text))

    expect(heard).toEqual([["closed", { failure, code, message: `assemblyai speech-to-text failed: ${failure} (${code})` }]])
    expect(socket.state).toBe("closed")
  })

  test.each([
    ["a refused key", 1008, "Unauthorized Connection: Invalid API key", "auth"],
    ["too many new sessions", 1008, "Unauthorized Connection: Too many concurrent sessions", "rate_limited"],
    ["a failure while the provider checked the key", 1011, "Error authenticating connection", "unavailable"],
    ["an end the owner never asked for", 1000, "", "unavailable"]
  ])("%s, told only by the close, is closed as %s", (_label, code, reason, failure) => {
    const { socket, heard } = connecting()
    socket.open()
    socket.peerClose(code, reason)

    expect(heard).toEqual([["closed", { failure, code, message: `assemblyai speech-to-text failed: ${failure} (${code})` }]])
  })

  test.each([
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limited"],
    [410, "unavailable"],
    [503, "unavailable"]
  ])("a handshake answered with HTTP %i is closed as %s", (status, failure) => {
    const { socket, heard } = connecting()
    socket.refuse(status)

    expect(heard).toEqual([["closed", { failure, code: status, message: `assemblyai speech-to-text failed: ${failure} (${status})` }]])
  })

  test("a Termination the owner never asked for ends nothing by itself: the close that follows it is the failure", () => {
    const { socket, heard } = streaming()
    socket.deliver(TERMINATION)
    const heardAfterTheMessage = [...heard]
    socket.peerClose(1000)

    expect(heardAfterTheMessage).toEqual([])
    expect(heard).toEqual([
      ["closed", { failure: "unavailable", code: 1000, message: "assemblyai speech-to-text failed: unavailable (1000)" }]
    ])
  })

  test("a connection that drops is closed as unavailable, with no code, whether or not it had come up", () => {
    const up = streaming()
    up.socket.fail(new Error("the line dropped"))
    const never = connecting()
    never.socket.fail(new Error("no route to the host"))

    const unavailable = ["closed", { failure: "unavailable", code: undefined, message: "assemblyai speech-to-text failed: unavailable" }]
    expect(up.heard).toEqual([unavailable])
    expect(never.heard).toEqual([unavailable])
  })

  test("hears closed once and nothing after it, and does nothing more", async () => {
    const { stream, socket, heard, clock } = streaming()
    stream.send(audio(0, 400))
    socket.deliver(failing(1008, "Unauthorized Connection: Invalid API key"))
    stream.send(audio(400, 1_600))
    stream.updateKeyterms(["Priya Raman"])
    stream.abort()
    await stream.finish()
    await settle()
    clock.advance(60_000)

    expect(heard).toHaveLength(1)
    expect(socket.sent).toEqual([])
  })

  test("leaves no timer behind once it is over, however it came to be", async () => {
    const finished = streaming()
    const finishing = finished.stream.finish()
    const pendingWhileItWaits = finished.clock.pendingTimers
    finished.socket.deliver(TERMINATION)
    await finishing
    const aborted = streaming()
    void aborted.stream.finish()
    aborted.stream.abort()
    const failed = streaming()
    void failed.stream.finish()
    failed.socket.fail(new Error("the line dropped"))

    expect(pendingWhileItWaits).toBe(1)
    expect([finished.clock.pendingTimers, aborted.clock.pendingTimers, failed.clock.pendingTimers]).toEqual([0, 0, 0])
  })

  test("leaves in the log what it lost on its way, as counts, and nothing else: no key, nothing said and no key term", () => {
    const { platform, stream, socket } = streaming(["Priya Raman"])
    stream.updateKeyterms(["billing migration"])
    socket.deliver(turn("Who owns the billing migration?", WHO_OWNS, true))
    socket.deliver("Who owns the billing migration?")
    const whileItIsOpen = [...platform.logger.records]
    socket.deliver(failing(1008, "Unauthorized Connection: Invalid API key"))

    expect(whileItIsOpen).toEqual([])
    expect(platform.logger.records).toEqual([
      { level: "info", scope: "stt", event: "stream_closed", fields: { provider: "assemblyai", droppedSamples: 0, skippedMessages: 1 } }
    ])
  })

  test("logs its counts once, however it ends: finished, aborted or failed, with the audio it had to drop among them", async () => {
    const finished = streaming()
    const finishing = finished.stream.finish()
    finished.socket.deliver(TERMINATION)
    await finishing
    const aborted = connecting()
    for (let frame = 0; frame < 300; frame++) aborted.stream.send(audio(frame * 320, 320))
    aborted.stream.abort()
    aborted.stream.abort()
    await settle()
    const failed = streaming()
    failed.socket.deliver(HEARTBEAT)
    failed.socket.peerClose(1011, "Error authenticating connection")

    const counts = (bench: typeof finished): unknown[] => bench.platform.logger.records.map((record) => [record.event, record.fields])
    expect(counts(finished)).toEqual([["stream_closed", { provider: "assemblyai", droppedSamples: 0, skippedMessages: 0 }]])
    expect(counts(aborted)).toEqual([["stream_closed", { provider: "assemblyai", droppedSamples: 16_000, skippedMessages: 0 }]])
    expect(counts(failed)).toEqual([["stream_closed", { provider: "assemblyai", droppedSamples: 0, skippedMessages: 1 }]])
  })
})

// A provider that takes the connection and the audio and never says a word would be sent a whole meeting for nothing.
describe("an AssemblyAI stream whose provider says nothing", () => {
  const UNAVAILABLE = ["closed", { failure: "unavailable", code: undefined, message: "assemblyai speech-to-text failed: unavailable" }]

  test("has failed as unavailable once it was sent five seconds of audio, over five seconds, and no message came", async () => {
    const { stream, socket, heard, clock } = connecting()
    socket.open()

    speak(stream, clock, 0, 4_900)
    const beforeFiveSeconds = { heard: [...heard], state: socket.state }
    speak(stream, clock, 4_900, 5_200)
    const insideTheCalls = [...heard]
    await settle()
    stream.send(audio(0, 1_600))

    expect(beforeFiveSeconds).toEqual({ heard: [], state: "open" })
    // The listener hears of it only once the call that sent the audio has returned.
    expect(insideTheCalls).toEqual([])
    expect(heard).toEqual([UNAVAILABLE])
    expect(socket.state).toBe("closed")
    // The provider is told that the stream is over, as it is of any stream that is cut off: it may be billing for it.
    expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "Terminate" }))
    expect(clock.pendingTimers).toBe(0)
  })

  test("is left alone however long it is sent audio, once the provider has said that the session began", () => {
    const { stream, socket, heard, clock } = streaming()

    speak(stream, clock, 0, 60_000)

    expect([socket.state, heard]).toEqual(["open", []])
  })

  test("has failed all the same when every message that came was one it does not expect, and counts those", async () => {
    const { platform, stream, socket, heard, clock } = connecting()
    socket.open()
    socket.deliver(HEARTBEAT)
    speak(stream, clock, 0, 3_000)
    socket.deliver("Who owns the billing migration?")

    speak(stream, clock, 3_000, 5_200)
    await settle()

    expect(heard).toEqual([UNAVAILABLE])
    expect(platform.logger.records).toEqual([
      { level: "info", scope: "stt", event: "stream_closed", fields: { provider: "assemblyai", droppedSamples: 0, skippedMessages: 2 } }
    ])
  })

  test("is given five seconds on the clock too: audio that was kept and sent all at once says nothing about how long it has waited", async () => {
    const { stream, socket, heard, clock } = connecting()
    for (let frame = 0; frame < 250; frame++) stream.send(audio(frame * 320, 320))
    socket.open()

    speak(stream, clock, 5_000, 9_900)
    const beforeFiveSeconds = socket.state
    speak(stream, clock, 9_900, 10_200)
    await settle()

    expect(beforeFiveSeconds).toBe("open")
    expect(heard).toEqual([UNAVAILABLE])
  })

  test("has not failed while audio does not flow: a stream that is sent nothing loses nothing", async () => {
    const { stream, socket, heard, clock } = connecting()
    socket.open()

    speak(stream, clock, 0, 1_000)
    clock.advance(10 * 60_000)
    speak(stream, clock, 1_000, 2_000)
    await settle()

    expect([socket.state, heard]).toEqual(["open", []])
  })

  test("is not ended this way before the connection is up, nor once it was asked to finish", async () => {
    const waiting = connecting()
    speak(waiting.stream, waiting.clock, 0, 6_000)
    const finishing = connecting()
    finishing.socket.open()
    speak(finishing.stream, finishing.clock, 0, 4_900)
    const finished = finishing.stream.finish()
    speak(finishing.stream, finishing.clock, 4_900, 6_000)
    finishing.socket.deliver(TERMINATION)
    await finished

    expect([waiting.socket.state, waiting.heard]).toEqual(["connecting", []])
    expect(finishing.heard).toEqual([["closed"]])
  })
})
