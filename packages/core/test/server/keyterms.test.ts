import { AUDIO_CHANNEL_MICROPHONE, AUDIO_CHANNEL_SYSTEM, AUDIO_SAMPLE_RATE_HZ, type AudioChannel, type AudioFrame } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { personRef, type Reading } from "../../src/connectors/contract"
import { createFixtureConnector } from "../../src/connectors/fixture/index"
import { appendReading } from "../../src/ingest/append"
import { isoTime } from "../../src/ingest/encoding"
import { syncStream } from "../../src/ingest/sync"
import { reconnectDelayMs } from "../../src/live/session"
import type { SttProviderName } from "../../src/live/stt/types"
import { memorySecrets } from "../../src/platform/secrets"
import { createKeytermSource, KEYTERM_PEOPLE_MS } from "../../src/server/keyterms"
import {
  insertAccount,
  replaceCalendarWindow,
  saveCalendarRead,
  setAccountStatus,
  writeSetting,
  writeSettings,
  type CalendarRow
} from "../../src/store/index"
import { createTestPlatform, FakeClock, ScriptedStt, type ScriptedSocket } from "../../src/testing/index"
import { ownConnection } from "../component/support"
import { ACCOUNT, append, issue, NEVER, openBench, person, removal, type Bench } from "../ingest/support"
import { textsOf } from "../live/stt/support"
import { planOf } from "../store/support"
import { clockAfter, liveParts, ownTestCore, SMALL_WORKSPACE, STT_KEYS } from "./support"

// What the sample workspace gives, in the order the terms are chosen in, with the clock just after its last moment.
const FROM_SAMPLE = [
  "Jonas Reiter",
  "Ines Calder",
  "Theo Brandt",
  "Maya Okafor",
  "Sam Whitlock",
  "Billing migration",
  "ledger-service",
  "ENG"
]

// How each setting is read: by its key.
const SETTING_READ = "SEARCH settings USING INDEX sqlite_autoindex_settings_1 (key=?)"

/** So many made-up terms of the user's own, each with its number. */
const numbered = (count: number): string[] => Array.from({ length: count }, (_value, index) => `Made-up term ${index}`)

/** The people invited while no meeting in session has a brief. */
const NOBODY = (): string[] => []

/** A bench that holds the sample workspace, with the clock just after its last moment: 2026-11-07T00:00:00.000Z. */
async function sampleBench(): Promise<Bench> {
  const bench = openBench(clockAfter(SMALL_WORKSPACE))
  const connector = createFixtureConnector({ files: createTestPlatform().files(SMALL_WORKSPACE) })
  for (const stream of await connector.streams()) await syncStream(bench, { account: { id: ACCOUNT }, connector, stream, signal: NEVER })
  return bench
}

/** The engine's steps for each statement that one call for the provider runs, one entry a statement, less the reads of a setting. */
function storeReadsOfACall(bench: Bench, provider: SttProviderName): string[] {
  return planOf(bench.db, (db) => createKeytermSource({ ...bench, db, attendees: NOBODY })(provider))
    .split(" || ")
    .filter((steps) => steps !== SETTING_READ)
}

const FRAME_SAMPLES = AUDIO_SAMPLE_RATE_HZ / 50
const PROVIDERS = [
  ["Deepgram", "deepgram"],
  ["AssemblyAI", "assemblyai"]
] as const
// What a client sends while no audio flows, as the clock moves on: the tests read every other text.
const KEEP_ALIVE = JSON.stringify({ type: "KeepAlive" })

/**
 * A session at one provider, whose key alone the core holds, with the provider's own client on a scripted socket: the system
 * channel has been sent a frame, and its stream's connection is up.
 */
function listening(bench: Bench, provider: SttProviderName) {
  const key = `${provider}.apiKey` as const
  const parts = liveParts({ bench, secrets: { [key]: STT_KEYS[key] } })
  const { session } = parts.sessionService
  const { meetingId } = session.start({ connectionId: "connection-1", keep: false, source: "audio" })
  session.audio("connection-1", { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 0, samples: new Int16Array(FRAME_SAMPLES) })
  const socket = parts.sockets.last()
  socket.open()
  return { ...parts, meetingId, socket }
}

/** Has AssemblyAI say that its session has begun, which is when its client sends key terms; Deepgram's says nothing of the kind. */
function begun(socket: ScriptedSocket, provider: SttProviderName): ScriptedSocket {
  if (provider === "assemblyai") socket.deliver(JSON.stringify({ type: "Begin", id: "made-up-session", expires_at: 1796432400 }))
  return socket
}

/** Has the provider say a line that ends a turn, so many seconds into the stream. */
function endTurn(socket: ScriptedSocket, provider: SttProviderName, second: number): void {
  if (provider === "deepgram") {
    const words = [{ word: "thanks", punctuated_word: "Thanks.", start: second, end: second + 0.2 }]
    const results = { type: "Results", is_final: true, speech_final: true, channel: { alternatives: [{ transcript: "Thanks.", words }] } }
    socket.deliver(JSON.stringify(results))
  } else {
    const words = [{ text: "Thanks.", start: second * 1000, end: second * 1000 + 200 }]
    socket.deliver(JSON.stringify({ type: "Turn", end_of_turn: true, turn_is_formatted: true, transcript: "Thanks.", words }))
  }
}

/** Has Deepgram take the change of key terms that awaits its answer: its client sends no other while one waits. */
function taken(socket: ScriptedSocket): void {
  socket.deliver(JSON.stringify({ type: "ConfigureSuccess" }))
}

/** The address a socket was opened at, with what it encodes decoded: a term in it shows however it was written. */
function addressOf(socket: ScriptedSocket): string {
  return decodeURIComponent(socket.url.replaceAll("+", " "))
}

/** Every text a socket was sent but those that keep its connection alive, in order. */
function told(socket: ScriptedSocket): unknown[] {
  return textsOf(socket).filter((text) => JSON.stringify(text) !== KEEP_ALIVE)
}

/** Has the provider end a stream's connection, and opens the connection of the stream the session opens in its place. */
function reopened(parts: ReturnType<typeof listening>, provider: SttProviderName): ScriptedSocket {
  parts.socket.peerClose(1011, "made-up internal error")
  parts.bench.clock.advance(reconnectDelayMs(1))
  const socket = parts.sockets.last()
  socket.open()
  return begun(socket, provider)
}

describe("the key terms for a provider", () => {
  test("are none while key terms are switched off, which is how a core starts", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })

    expect([keyterms("deepgram"), keyterms("assemblyai")]).toEqual([[], []])
  })

  test("are the user's own, then the people named in the last 30 days, the open projects, the repositories and the issue prefixes", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook", "dual-write"] }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })

    expect([keyterms("deepgram"), keyterms("assemblyai")]).toEqual([
      ["Tallybrook", "dual-write", ...FROM_SAMPLE],
      ["Tallybrook", "dual-write", ...FROM_SAMPLE]
    ])
  })

  test("are the user's own, then the people invited to the meeting in session, then what the sources name, each name once", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Kestrel"] }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees: () => ["Pat Quill", "Maya Okafor"] })

    expect(keyterms("deepgram")).toEqual(["Kestrel", "Pat Quill", "Maya Okafor", ...FROM_SAMPLE.filter((term) => term !== "Maya Okafor")])
  })

  test("ask for the people invited only while there is room: one is the 50th at Deepgram after 49 of the user's own, and none after 50", async () => {
    const bench = await sampleBench()
    let asked = 0
    const attendees = (): string[] => {
      asked += 1
      return ["Pat Quill", "Maya Okafor"]
    }
    const keyterms = createKeytermSource({ ...bench, attendees })
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": numbered(49) }, bench.logger)
    const withRoom = keyterms("deepgram")
    const askedWithRoom = asked
    writeSettings(bench.db, { "stt.ownTerms": numbered(50) }, bench.logger)

    expect(withRoom).toEqual([...numbered(49), "Pat Quill"])
    expect(keyterms("deepgram")).toEqual(numbered(50))
    expect([askedWithRoom, asked]).toEqual([1, 1])
  })

  test("leave out a person invited whose name holds a blocked one", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Kestrel"], "stt.blockedTerms": ["Quill"] }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees: () => ["Pat Quill", "Maya Okafor"] })

    expect(keyterms("deepgram")).toEqual(["Kestrel", "Maya Okafor", ...FROM_SAMPLE.filter((term) => term !== "Maya Okafor")])
  })

  test("ask nothing of the people invited while key terms are switched off", async () => {
    const bench = await sampleBench()
    let asked = 0
    const attendees = (): string[] => {
      asked += 1
      return ["Pat Quill"]
    }
    writeSettings(bench.db, { "stt.ownTerms": ["Kestrel"] }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees })

    expect([keyterms("deepgram"), keyterms("assemblyai")]).toEqual([[], []])
    expect(asked).toBe(0)
  })

  test("name a person an event named exactly 30 days ago, and not one named a millisecond before that", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })
    // Sam Whitlock was last named at 2026-10-30T16:05:00.000Z, the earliest of the five.
    bench.clock.advance(Date.parse("2026-10-30T16:05:00.000Z") + 2_592_000_000 - bench.clock.now())
    const atTheEdge = keyterms("deepgram")
    bench.clock.advance(1)

    expect(atTheEdge).toEqual(FROM_SAMPLE)
    expect(keyterms("deepgram")).toEqual(FROM_SAMPLE.filter((term) => term !== "Sam Whitlock"))
  })

  test("are 50 at the most for Deepgram and 100 for AssemblyAI", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": numbered(100) }, bench.logger)
    const full = [keyterms("deepgram"), keyterms("assemblyai")]
    writeSettings(bench.db, { "stt.ownTerms": numbered(49) }, bench.logger)
    const deepgram = keyterms("deepgram")
    writeSettings(bench.db, { "stt.ownTerms": numbered(99) }, bench.logger)
    const assemblyai = keyterms("assemblyai")

    expect(full).toEqual([numbered(50), numbered(100)])
    expect(deepgram).toEqual([...numbered(49), "Jonas Reiter"])
    expect(assemblyai).toEqual([...numbered(99), "Jonas Reiter"])
  })

  test("leave out what is blocked, wherever it comes from", async () => {
    const bench = await sampleBench()
    const changes = { "stt.keyterms": true, "stt.ownTerms": ["Okafor", "Tallybrook"], "stt.blockedTerms": ["okafor", "ENG"] }
    writeSettings(bench.db, changes, bench.logger)

    expect(createKeytermSource({ ...bench, attendees: NOBODY })("assemblyai")).toEqual([
      "Tallybrook",
      "Jonas Reiter",
      "Ines Calder",
      "Theo Brandt",
      "Sam Whitlock",
      "Billing migration",
      "ledger-service"
    ])
  })

  test("leave out a person whose own entry no source shows any more, and name one whom another source still shows", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const hide = (source: string, objectId: string): void => {
      const reading: Reading = {
        events: [],
        gone: [{ objectId, kind: "person", how: "hidden" }],
        failures: [],
        at: "2026-11-07T00:00:00.000Z"
      }
      appendReading(bench, { accountId: ACCOUNT, stream: "people", source, reading })
    }
    // Both of Sam Whitlock's entries, and Maya Okafor's in Slack alone, while Linear and Google Drive still show hers.
    hide("slack", "slack:user:U03")
    hide("linear", "linear:user:00000000-0000-4000-8000-000000000103")
    hide("slack", "slack:user:U01")

    expect(createKeytermSource({ ...bench, attendees: NOBODY })("deepgram")).toEqual(FROM_SAMPLE.filter((term) => term !== "Sam Whitlock"))
  })

  test.each(["tombstone", "absent"] as const)("name a person an item named in the last 30 days also once that item is gone: %s", (op) => {
    const bench = openBench(new FakeClock(Date.parse("2026-11-20T12:00:00.000Z")))
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    // His own entry is older than 30 days, and the issue assigned to him is not.
    const own = person("q1", { displayName: "Quentin Okoro", handle: "qokoro", email: null }, { occurredAt: "2026-09-01T00:00:00.000Z" })
    const assigned = issue(
      "issue-9",
      { key: "OPS-9", refs: { assignee: [personRef("linear", "q1")] } },
      { occurredAt: "2026-11-15T00:00:00.000Z" }
    )
    append(bench, [own, assigned])
    const named = createKeytermSource({ ...bench, attendees: NOBODY })("deepgram")
    append(bench, [removal(op, assigned, "2026-11-16T00:00:00.000Z")])

    expect(named).toEqual(["Quentin Okoro", "OPS"])
    // The time he was last named stays, while the issue's prefix goes with the issue.
    expect(createKeytermSource({ ...bench, attendees: NOBODY })("deepgram")).toEqual(["Quentin Okoro"])
  })

  test("are read afresh at each call: a term stored between two calls is in the second list, and the switch turned off empties the third", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const first = keyterms("deepgram")
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const second = keyterms("deepgram")
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)

    expect([first, second, keyterms("deepgram")]).toEqual([FROM_SAMPLE, ["Tallybrook", ...FROM_SAMPLE], []])
  })

  test("cannot be read while the stored list of blocked terms does not fit its schema, unless key terms are switched off", async () => {
    const bench = await sampleBench()
    const keyterms = createKeytermSource({ ...bench, attendees: NOBODY })
    writeSettings(bench.db, { "stt.keyterms": true, "stt.blockedTerms": ["Okafor"] }, bench.logger)
    const readable = keyterms("deepgram")
    // As a build with other limits, or a hand on the file, would leave it: a term of 51 characters.
    writeSetting(bench.db, "stt.blockedTerms", ["Okafor", "q".repeat(51)])

    expect(readable).toEqual(FROM_SAMPLE.filter((term) => term !== "Maya Okafor"))
    // Read as empty, the list would block nothing; the message names the setting and nothing that was stored.
    expect(() => keyterms("deepgram")).toThrow(/^setting stt\.blockedTerms does not match its schema$/)
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)
    expect(keyterms("deepgram")).toEqual([])
  })

  test("are read from nothing but the settings while key terms are switched off, or while the user's own terms fill the list", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": numbered(50) }, bench.logger)
    const off = storeReadsOfACall(bench, "deepgram")
    writeSettings(bench.db, { "stt.keyterms": true }, bench.logger)
    const filled = storeReadsOfACall(bench, "deepgram")
    const roomForMore = storeReadsOfACall(bench, "assemblyai")

    expect([off, filled]).toEqual([[], []])
    // With room for more the people are read, through the index of their person: a read of the store is seen where there is one.
    expect(roomForMore.join(" || ")).toContain("SCAN i USING INDEX identity_principal")
  })
})

describe("how long ago an event may have named a person for their name to be a key term", () => {
  test("is 30 days: 2,592,000,000 ms", () => {
    expect(KEYTERM_PEOPLE_MS).toBe(2_592_000_000)
  })
})

// The provider's own client runs on a scripted socket, under a session handed the wiring's function.
describe("a session at Deepgram", () => {
  test("sends a stream at most 50 terms, in a Configure message, and none in the address", async () => {
    const bench = await sampleBench()
    // 57 to be had: 49 of the user's own and the 8 the sample gives.
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": numbered(49) }, bench.logger)
    const { socket } = listening(bench, "deepgram")

    expect(told(socket)).toEqual([{ type: "Configure", keyterms: [...numbered(49), "Jonas Reiter"] }])
    expect(addressOf(socket)).not.toMatch(/keyterm|made-up term|jonas/i)
  })

  test("replaces the terms at a turn's end 60,000 ms after the stream was given them, and not at one a millisecond before", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const { socket } = listening(bench, "deepgram")
    const counts = [told(socket).length]
    taken(socket)
    writeSettings(bench.db, { "stt.ownTerms": ["Quollworks"] }, bench.logger)

    bench.clock.advance(59_999)
    endTurn(socket, "deepgram", 1)
    counts.push(told(socket).length)
    bench.clock.advance(1)
    endTurn(socket, "deepgram", 2)
    counts.push(told(socket).length)
    taken(socket)
    writeSettings(bench.db, { "stt.ownTerms": ["Numbat Labs"] }, bench.logger)
    bench.clock.advance(59_999)
    endTurn(socket, "deepgram", 3)
    counts.push(told(socket).length)
    bench.clock.advance(1)
    endTurn(socket, "deepgram", 4)
    counts.push(told(socket).length)

    expect(counts).toEqual([1, 1, 2, 2, 3])
    expect(told(socket)).toEqual([
      { type: "Configure", keyterms: ["Tallybrook", ...FROM_SAMPLE] },
      { type: "Configure", keyterms: ["Quollworks", ...FROM_SAMPLE] },
      { type: "Configure", keyterms: ["Numbat Labs", ...FROM_SAMPLE] }
    ])
  })

  test("never sends a blocked term, alone or as part of a longer one, as the stream opens or later", async () => {
    const bench = await sampleBench()
    const changes = { "stt.keyterms": true, "stt.ownTerms": ["Okafor", "Tallybrook"], "stt.blockedTerms": ["okafor", "ENG"] }
    writeSettings(bench.db, changes, bench.logger)
    const { socket } = listening(bench, "deepgram")
    taken(socket)
    writeSettings(bench.db, { "stt.ownTerms": ["Okafor-Brandt review", "Quollworks"] }, bench.logger)
    bench.clock.advance(60_000)
    endTurn(socket, "deepgram", 1)

    const fromSample = ["Jonas Reiter", "Ines Calder", "Theo Brandt", "Sam Whitlock", "Billing migration", "ledger-service"]
    expect(told(socket)).toEqual([
      { type: "Configure", keyterms: ["Tallybrook", ...fromSample] },
      { type: "Configure", keyterms: ["Quollworks", ...fromSample] }
    ])
    const texts = socket.sent.filter((frame) => typeof frame === "string")
    expect([addressOf(socket), ...texts].join(" ")).not.toMatch(/okafor/i)
  })

  test("sends none while the switch is off, at the opening and at any turn's end", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const { socket } = listening(bench, "deepgram")
    bench.clock.advance(60_000)
    endTurn(socket, "deepgram", 1)

    expect(told(socket)).toEqual([])
    expect(addressOf(socket)).not.toMatch(/keyterm|tallybrook/i)
  })

  test("clears the provider's list at the next turn's end once the switch is turned off in a meeting, and leaves the stream's row marked", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const { socket } = listening(bench, "deepgram")
    taken(socket)
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)
    bench.clock.advance(60_000)
    endTurn(socket, "deepgram", 1)

    expect(told(socket)).toEqual([
      { type: "Configure", keyterms: ["Tallybrook", ...FROM_SAMPLE] },
      { type: "Configure", keyterms: [] }
    ])
    expect(bench.db.all("SELECT keyterms FROM stt_usage")).toEqual([{ keyterms: 1 }])
  })

  test("sends a stream that is opened after a source was removed nothing of that source", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    setAccountStatus(bench.db, ACCOUNT, "disconnected")
    const { socket } = listening(bench, "deepgram")

    expect(told(socket)).toEqual([{ type: "Configure", keyterms: ["Tallybrook"] }])
  })
})

describe("a session at AssemblyAI", () => {
  test("sends a stream at most 100 terms, in an UpdateConfiguration message once the session has begun, and none in the address", async () => {
    const bench = await sampleBench()
    // 107 to be had: 99 of the user's own and the 8 the sample gives.
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": numbered(99) }, bench.logger)
    const { socket } = listening(bench, "assemblyai")
    const beforeBegin = told(socket)
    begun(socket, "assemblyai")

    expect(beforeBegin).toEqual([])
    expect(told(socket)).toEqual([{ type: "UpdateConfiguration", keyterms_prompt: [...numbered(99), "Jonas Reiter"] }])
    expect(addressOf(socket)).not.toMatch(/keyterm|made-up term|jonas/i)
  })

  test("sends none while the switch is off: after the session has begun and at a turn's end 60,000 ms later, the socket was sent no text but KeepAlive", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const { socket } = listening(bench, "assemblyai")
    begun(socket, "assemblyai")
    bench.clock.advance(60_000)
    endTurn(socket, "assemblyai", 1)

    expect(told(socket)).toEqual([])
    expect(textsOf(socket).length).toBeGreaterThan(0)
    expect(addressOf(socket)).not.toMatch(/keyterm|tallybrook/i)
  })

  test("goes on without key terms once the provider has twice ended a stream over what it was sent, and is not paused", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const parts = listening(bench, "assemblyai")
    const toldTheRefused: unknown[][] = []
    for (const failures of [1, 2]) {
      const socket = parts.sockets.last()
      if (socket.state === "connecting") socket.open()
      begun(socket, "assemblyai")
      toldTheRefused.push(told(socket))
      // On a failure the provider sends an Error message and then closes the connection; 3006 is its code for a message it
      // would not take.
      socket.deliver(JSON.stringify({ type: "Error", error_code: 3006, error: "made-up refusal of the configuration" }))
      bench.clock.advance(reconnectDelayMs(failures))
    }
    const third = parts.sockets.last()
    third.open()
    begun(third, "assemblyai")

    const list = { type: "UpdateConfiguration", keyterms_prompt: ["Tallybrook", ...FROM_SAMPLE] }
    expect(parts.sockets.sockets).toHaveLength(3)
    expect([...toldTheRefused, told(third)]).toEqual([[list], [list], []])
    expect(parts.sessionService.standing().state).toBe("live")
    const failed = bench.logger.records.filter((record) => record.event === "stream_failed").map((record) => record.fields)
    expect(failed).toMatchObject([
      { failure: "bad_request", code: 3006, failures: 1 },
      { failure: "bad_request", code: 3006, failures: 2 }
    ])
    const dropped = bench.logger.records.filter((record) => record.event === "keyterms_dropped")
    expect(dropped.map(({ level, scope, fields }) => ({ level, scope, fields }))).toEqual([
      { level: "warn", scope: "live", fields: { meetingId: parts.meetingId, channel: "system" } }
    ])
    bench.logger.assertNoContent(["Tallybrook", ...FROM_SAMPLE, "made-up refusal"])
  })
})

describe("a stream opened in place of one that failed", () => {
  test.each(PROVIDERS)("is sent no term at %s while the switch is off, and neither was the stream before it", async (_name, provider) => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const parts = listening(bench, provider)
    begun(parts.socket, provider)
    const second = reopened(parts, provider)

    expect(parts.sockets.sockets).toHaveLength(2)
    expect([told(parts.socket), told(second)]).toEqual([[], []])
    expect(addressOf(second)).not.toMatch(/keyterm|tallybrook/i)
  })

  test.each(PROVIDERS)("is sent no term at %s once the switch was turned off in the meeting", async (_name, provider) => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"] }, bench.logger)
    const parts = listening(bench, provider)
    begun(parts.socket, provider)
    writeSettings(bench.db, { "stt.keyterms": false }, bench.logger)
    const second = reopened(parts, provider)

    // The stream before it kept the list it was given: it ended no turn after the switch was turned off.
    expect(told(parts.socket)).toHaveLength(1)
    expect(told(second)).toEqual([])
  })

  test("is sent no term while the stored list of blocked terms cannot be read, and the log says so without a term", async () => {
    const bench = await sampleBench()
    writeSettings(bench.db, { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"], "stt.blockedTerms": ["Okafor"] }, bench.logger)
    const parts = listening(bench, "deepgram")
    // As a build with other limits, or a hand on the file, would leave it: a term of 51 characters.
    writeSetting(bench.db, "stt.blockedTerms", ["Okafor", "q".repeat(51)])
    const second = reopened(parts, "deepgram")

    expect(told(parts.socket)).toHaveLength(1)
    expect(told(second)).toEqual([])
    const failed = bench.logger.records.filter((record) => record.event === "keyterms_failed")
    expect(failed.map(({ level, scope, fields }) => ({ level, scope, fields }))).toEqual([
      {
        level: "error",
        scope: "live",
        fields: { meetingId: parts.meetingId, error: "KurokoError", message: "setting stt.blockedTerms does not match its schema" }
      }
    ])
    bench.logger.assertNoContent(["Okafor", "Tallybrook"])
  })
})

describe("a whole core's meeting session", () => {
  test("gives each stream as it opens the terms a window saved, and none while key terms are switched off", async () => {
    const stt = new ScriptedStt()
    const { client, platform } = await ownTestCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const frame = (channel: AudioChannel): AudioFrame => ({ channel, firstSample: 0, samples: new Int16Array(FRAME_SAMPLES) })
    await client.call("settings.update", { changes: { "stt.ownTerms": ["Tallybrook"] } })
    await client.call("session.start", { source: "audio", keep: false })
    client.sendAudio(frame(AUDIO_CHANNEL_SYSTEM))
    // The core serves a connection in order, so by this answer it has taken every frame sent before it.
    await client.call("settings.update", { changes: { "stt.keyterms": true } })
    client.sendAudio(frame(AUDIO_CHANNEL_MICROPHONE))
    await client.call("session.get", {})

    expect(stt.streams.map((stream) => stream.keyterms)).toEqual([[], ["Tallybrook"]])
    platform.logger.assertNoContent(["Tallybrook"])
  })

  // Made up: a Google account the core does not run, so that its job records nothing over the rows, and a meeting it holds.
  const GOOGLE_ACCOUNT = "made-up-calendar"
  const INVITED = ["Ines Calder", "Pat Quill", "ines@calder", "pat@outside", "Made-up quarry sync", "evt-made-up-quarry-sync"]

  /** The meeting, inviting two people none of the core's sources names: it starts a minute after `now` and lasts half an hour. */
  function invitationAt(now: number): CalendarRow {
    return {
      eventId: "evt-made-up-quarry-sync",
      startsAt: isoTime(now + 60_000),
      endsAt: isoTime(now + 1_860_000),
      title: "Made-up quarry sync",
      description: "",
      organizer: null,
      attendees: [
        { email: "ines@calder.example", name: "Ines Calder", self: false, response: "accepted", optional: false, organizer: true },
        { email: "pat@outside.example", name: "Pat Quill", self: false, response: "needsAction", optional: false, organizer: false }
      ],
      conferenceUrl: "https://meet.example.com/made-up-quarry",
      link: null,
      updatedAt: null
    }
  }

  /**
   * A whole core that holds the speech keys, with key terms on, "Tallybrook" the user's own term and the calendar's switches as
   * given, all set before a read that ended well stored the invitation; a meeting started with its cue has been sent one frame.
   */
  async function invitedCore(switches: { "meeting.brief": boolean; "meeting.cue": boolean }) {
    const stt = new ScriptedStt()
    const testCore = await ownTestCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const { client, platform } = testCore
    // Before any row is written: a change of a setting while both switches are off erases every row.
    await client.call("settings.update", { changes: { "stt.keyterms": true, "stt.ownTerms": ["Tallybrook"], ...switches } })
    const db = ownConnection(testCore)
    const now = platform.clock.now()
    const invitation = invitationAt(now)
    insertAccount(db, { id: GOOGLE_ACCOUNT, source: "google", label: "google", config: {}, status: "connected", createdAt: isoTime(now) })
    const window = { from: isoTime(now - 1_800_000), to: isoTime(now + 64_800_000) }
    replaceCalendarWindow(db, GOOGLE_ACCOUNT, { ...window, rows: [invitation], leftOut: [], at: isoTime(now) })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: isoTime(now), error: null, limitedUntil: null })
    const event = { accountId: GOOGLE_ACCOUNT, eventId: invitation.eventId }
    await client.call("session.start", { source: "audio", keep: false, event })
    client.sendAudio({ channel: AUDIO_CHANNEL_SYSTEM, firstSample: 0, samples: new Int16Array(FRAME_SAMPLES) })
    await client.call("session.get", {})
    const shown = { ...event, title: invitation.title, startsAt: invitation.startsAt, endsAt: invitation.endsAt }
    return { ...testCore, stt, shown }
  }

  test("gives a stream the names of the people invited to the meeting matched to its event, after the user's own, while the brief is on", async () => {
    const { stt, platform } = await invitedCore({ "meeting.brief": true, "meeting.cue": false })

    expect(stt.streams.map((stream) => stream.keyterms)).toEqual([["Tallybrook", "Ines Calder", "Pat Quill"]])
    platform.logger.assertNoContent(INVITED)
  })

  test("gives a stream no name of the people invited while the cue alone is on, though the meeting is matched to its event", async () => {
    const { client, stt, platform, shown } = await invitedCore({ "meeting.brief": false, "meeting.cue": true })

    expect(await client.call("calendar.events", {})).toEqual({ cue: null, match: shown, candidates: [] })
    expect(stt.streams.map((stream) => stream.keyterms)).toEqual([["Tallybrook"]])
    platform.logger.assertNoContent(INVITED)
  })
})
