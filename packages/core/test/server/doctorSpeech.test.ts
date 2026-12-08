import type { DoctorCheck } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { CONNECTORS } from "../../src/connectors/registry"
import { createAllowList } from "../../src/platform/http"
import { doctorHandlers } from "../../src/server/doctor"
import { writeSettings } from "../../src/store/index"
import { createTestPlatform, RecordedHttp, type ScriptedSocket } from "../../src/testing/index"
import { NEVER, openBench, START, TurnHoldingClock, type Bench } from "../ingest/support"
import { audioOf, hasSettled, kindsOf, textsOf } from "../live/stt/support"
import { eventLoopTurn, liveParts, modelsOver, STT_KEYS } from "./support"

const DEEPGRAM = { "deepgram.apiKey": STT_KEYS["deepgram.apiKey"] }
const ASSEMBLYAI = { "assemblyai.apiKey": STT_KEYS["assemblyai.apiKey"] }
// AssemblyAI's messages in the form its streaming documentation showed on 2026-12-04.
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
const TERMINATION = JSON.stringify({ type: "Termination", audio_duration_seconds: 0, session_duration_seconds: 1 })
const INVALID_KEY = "Unauthorized Connection: Invalid API key"

function failing(code: number, text: string): string {
  return JSON.stringify({ type: "Error", error_code: code, error: text })
}

/**
 * The doctor's methods as a core builds them over a bench whose core holds the speech-to-text keys given, with the real
 * providers on scripted sockets, and runs no account of a source. `run` has the doctor run its checks once, for a caller
 * whose connection closes when `signal` aborts.
 */
function doctorHolding(keys: Record<string, string>, bench: Bench = openBench()) {
  const { stt, sessionService, sockets, secrets } = liveParts({ bench, secrets: keys })
  const { models, registry } = modelsOver(bench)
  const http = new RecordedHttp([], { allowList: createAllowList(), clock: bench.clock, logger: bench.logger })
  const { files, workers } = createTestPlatform()
  const sources = {
    connectors: CONNECTORS,
    secrets,
    sockets,
    files,
    workers,
    settings: () => ({ "sources.endpoints": {} })
  }
  const handlers = doctorHandlers({ ...bench, ...sources, vectorSearch: false, models, stt, sessionService, http, providers: registry })
  const run = async (signal: AbortSignal = NEVER): Promise<DoctorCheck[]> => {
    const call = { connectionId: "connection-1", signal, afterResponse: () => {}, publish: () => {} }
    return (await handlers["doctor.run"]({}, call)).checks
  }
  return { bench, sockets, sessionService, run }
}

/** The check of a key as the doctor answers with it: its fields always name the provider and say whether it was tried elsewhere. */
function keyCheck(provider: string, status: DoctorCheck["status"], code: string, fields: DoctorCheck["fields"] = {}): DoctorCheck {
  return { id: `key.${provider}`, status, code, fields: { provider, customAddress: false, ...fields } }
}

describe("the doctor's check of the speech-to-text key, at Deepgram", () => {
  test("is ok once Deepgram takes the stream as its connection opens, without waiting for the stream to close", async () => {
    const { sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    const socket = sockets.last()
    socket.open()
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("deepgram", "ok", "key_ok"))
    // The stream waits for the provider's last words before it closes, and the check does not wait with it.
    expect(socket.state).toBe("open")
  })

  test("ends the stream a turn after the open, never from inside it: it is sent CloseStream alone, and is closed within 5 s", async () => {
    const clock = new TurnHoldingClock(START)
    const { sockets, run } = doctorHolding(DEEPGRAM, openBench(clock))
    const running = run()
    const socket = sockets.last()
    socket.open()
    await eventLoopTurn()
    const atTheOpen = { sent: [...socket.sent], waiting: clock.waiting }
    clock.release()
    const [, , , speech] = await running
    // Past the 3 s at which a stream that still waited for audio would have been sent a keep-alive.
    clock.advance(4_999)
    const beforeItCloses = { texts: textsOf(socket), kinds: kindsOf(socket), state: socket.state }
    clock.advance(1)

    expect(atTheOpen).toEqual({ sent: [], waiting: 1 })
    expect(speech).toEqual(keyCheck("deepgram", "ok", "key_ok"))
    expect(beforeItCloses).toEqual({ texts: [{ type: "CloseStream" }], kinds: ["text"], state: "open" })
    expect(socket.state).toBe("closed")
  })

  test("is ok for a connection that opens at 9,999 ms, the last moment of the check's 10,000", async () => {
    const { bench, sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    bench.clock.advance(9_999)
    sockets.last().open()
    bench.clock.advance(1)
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("deepgram", "ok", "key_ok"))
  })

  test.each([
    [401, "fail", "key_rejected"],
    [402, "fail", "key_rejected"],
    [403, "fail", "key_restricted"],
    [429, "warn", "rate_limited"],
    [400, "warn", "check_failed"],
    [500, "unknown", "unavailable"]
  ] as const)("answers a handshake refused with HTTP %i as %s %s, with that status", async (status, verdict, code) => {
    const { sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    sockets.last().refuse(status)
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("deepgram", verdict, code, { status }))
  })

  test("says Deepgram could not be reached, with no status, when the connection drops before it opens", async () => {
    const { sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    sockets.last().fail(new Error("no route to the host"))
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("deepgram", "unknown", "unavailable"))
  })

  test("says Deepgram did not answer when the connection has not opened by 10,000 ms, and closes it having sent nothing", async () => {
    const { bench, sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    bench.clock.advance(9_999)
    const before = await hasSettled(running)
    bench.clock.advance(1)
    const [, , , speech] = await running

    expect(before).toBe(false)
    expect(speech).toEqual(keyCheck("deepgram", "unknown", "no_reply"))
    expect([sockets.last().state, sockets.last().sent]).toEqual(["closed", []])
  })
})

describe("the doctor's check of the speech-to-text key, at AssemblyAI", () => {
  test("is ok once AssemblyAI says the session began, not at the open, and ends it with Terminate, the one message it is sent", async () => {
    const { sockets, run } = doctorHolding(ASSEMBLYAI)
    const running = run()
    const socket = sockets.last()
    socket.open()
    const atTheOpen = await hasSettled(running)
    socket.deliver(BEGIN)
    const [, , , speech] = await running
    socket.deliver(TERMINATION)

    expect(atTheOpen).toBe(false)
    expect(speech).toEqual(keyCheck("assemblyai", "ok", "key_ok"))
    expect(textsOf(socket)).toEqual([{ type: "Terminate" }])
    expect(kindsOf(socket)).toEqual(["text"])
    expect(socket.state).toBe("closed")
  })

  test("says AssemblyAI did not answer when the connection opened and no Begin came by 10,000 ms, and ends the session", async () => {
    const { bench, sockets, run } = doctorHolding(ASSEMBLYAI)
    const running = run()
    const socket = sockets.last()
    socket.open()
    bench.clock.advance(9_999)
    const before = await hasSettled(running)
    bench.clock.advance(1)
    const [, , , speech] = await running

    expect(before).toBe(false)
    expect(speech).toEqual(keyCheck("assemblyai", "unknown", "no_reply"))
    expect(socket.state).toBe("closed")
    expect(audioOf(socket)).toEqual([])
  })

  test.each([
    [
      "a key it refused, in an Error message",
      "fail",
      "key_rejected",
      (socket: ScriptedSocket) => socket.deliver(failing(1008, INVALID_KEY))
    ],
    ["a key it refused, by the close alone", "fail", "key_rejected", (socket: ScriptedSocket) => socket.peerClose(1008, INVALID_KEY)],
    [
      "too many new sessions, in an Error message",
      "warn",
      "rate_limited",
      (socket: ScriptedSocket) => socket.deliver(failing(1008, "Unauthorized Connection: Too many concurrent sessions"))
    ]
  ] as const)("answers %s with code 1008 as %s %s, with that code", async (_label, verdict, code, refuse) => {
    const { sockets, run } = doctorHolding(ASSEMBLYAI)
    const running = run()
    const socket = sockets.last()
    socket.open()
    refuse(socket)
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("assemblyai", verdict, code, { status: 1008 }))
  })

  test("keeps the first thing the stream says: a refusal that follows the Begin changes nothing", async () => {
    const { sockets, run } = doctorHolding(ASSEMBLYAI)
    const running = run()
    const socket = sockets.last()
    socket.open()
    socket.deliver(BEGIN)
    socket.deliver(failing(1008, INVALID_KEY))
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("assemblyai", "ok", "key_ok"))
  })
})

describe("the doctor's check of the speech-to-text key", () => {
  test.each([
    ["no key for either provider", {}, null],
    ["a key for AssemblyAI alone, while the settings name Deepgram", ASSEMBLYAI, "deepgram"]
  ] as const)("is not made, and opens no stream, while the core holds %s", async (_label, keys, chosen) => {
    const { bench, sockets, run } = doctorHolding(keys)
    writeSettings(bench.db, { "stt.provider": chosen }, bench.logger)

    const checks = await run()

    expect(checks.map(({ id }) => id)).toEqual(["store", "vectors", "clock"])
    expect(sockets.sockets).toEqual([])
  })

  test.each(["live", "paused"] as const)("says a meeting is in session, and opens no stream, while the session is %s", async (state) => {
    const { sockets, sessionService, run } = doctorHolding(DEEPGRAM)
    sessionService.session.start({ connectionId: "connection-1", keep: true, source: "audio" })
    if (state === "paused") sessionService.session.pause()

    const [, , , speech] = await run()

    expect(sessionService.standing().state).toBe(state)
    expect(speech).toEqual(keyCheck("deepgram", "unknown", "meeting_live"))
    expect(sockets.sockets).toEqual([])
  })

  test("says the key was tried at an address set in place of the provider's own, which is where the stream went", async () => {
    const { bench, sockets, run } = doctorHolding(DEEPGRAM)
    writeSettings(bench.db, { "stt.endpoints": { deepgram: "wss://proxy.example.test/v1/listen" } }, bench.logger)
    const running = run()
    const socket = sockets.last()
    socket.open()
    const [, , , speech] = await running

    expect(new URL(socket.url).host).toBe("proxy.example.test")
    expect(speech).toEqual(keyCheck("deepgram", "ok", "key_ok", { customAddress: true }))
  })

  test("says the provider did not answer, and ends the stream at once, when the caller's connection closes first", async () => {
    const caller = new AbortController()
    const { sockets, run } = doctorHolding(DEEPGRAM)
    const running = run(caller.signal)
    caller.abort()
    const [, , , speech] = await running

    expect(speech).toEqual(keyCheck("deepgram", "unknown", "no_reply"))
    expect([sockets.last().state, sockets.last().sent]).toEqual(["closed", []])
  })

  test("opens no stream for a caller whose connection had closed before the check began", async () => {
    const { sockets, run } = doctorHolding(DEEPGRAM)

    const [, , , speech] = await run(AbortSignal.abort())

    expect(speech).toEqual(keyCheck("deepgram", "unknown", "no_reply"))
    expect(sockets.sockets).toEqual([])
  })

  test("comes after the clock, and is logged once as it ends with how long it took, and never with the key", async () => {
    const { bench, sockets, run } = doctorHolding(DEEPGRAM)
    const running = run()
    bench.clock.advance(1_500)
    sockets.last().open()
    const checks = await running

    expect(checks.map(({ id }) => id)).toEqual(["store", "vectors", "clock", "key.deepgram"])
    expect(bench.logger.records.filter(({ scope }) => scope === "doctor")).toEqual([
      { level: "info", scope: "doctor", event: "checked", fields: { id: "store", status: "ok", code: "store_ok", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "vectors", status: "warn", code: "vectors_off", ms: 0 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "key.deepgram", status: "ok", code: "key_ok", ms: 1500 } },
      { level: "info", scope: "doctor", event: "checked", fields: { id: "clock", status: "unknown", code: "no_server_time", ms: 0 } }
    ])
    bench.logger.assertNoContent([STT_KEYS["deepgram.apiKey"]])
  })
})
