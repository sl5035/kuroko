import fs from "node:fs"
import path from "node:path"
import {
  AUDIO_SAMPLE_RATE_HZ,
  type EventName,
  type MethodParams,
  type MethodResult,
  SETTINGS,
  WINDOW_METHODS,
  WINDOW_SETTING_KEYS
} from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import * as z from "zod"
import { connectCore } from "../../src/client/index"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS } from "../../src/ingest/truncate"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { reconnectDelayMs } from "../../src/live/session"
import { startCore } from "../../src/main"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { appendMeetingLine, insertMeeting, MIGRATIONS, openDatabase, openStore, readBackupState, type Db } from "../../src/store/index"
import {
  createTestPlatform,
  FakeClock,
  MemoryLogger,
  ScriptedStt,
  type TempHome,
  type TestCore,
  type TestCoreOptions
} from "../../src/testing/index"
import { filesHolding, logRecords, ownTempHome, stoppedAfterTest, temporary } from "../platform/support"
import { eventLoopTurn, greetedPeer, ownTestCore, type RecordedEvent, recordedSession, STT_KEYS } from "../server/support"

type Said = MethodParams<"session.transcriptEvent">
type Line = MethodResult<"meetings.get">["lines"][number]

const EVENTS = recordedSession()
const TITLE = "Cutover check-in"
const START = Date.UTC(2026, 10, 18, 15)
const AT_START = new Date(START).toISOString()
const SESSION_EVENTS: EventName[] = ["session.state", "session.transcript", "session.notice", "meetings.changed"]
const ECHO = "then the read only window starts at ten in the evening on the twenty first"
// The lines the recording comes to, as [channel, start, end, words, echo], in the order a session stores them at their recorded times.
const LINES: [Line["channel"], number, number, string, boolean][] = [
  ["system", 1_200, 6_400, "Okay, cutover check-in. Theo, is dual-write still clean in production?", false],
  [
    "microphone",
    7_600,
    13_900,
    "Yes. Dual-write has been clean in production since the third, and the backfill dry run matched every invoice.",
    false
  ],
  ["system", 15_200, 18_300, "Good. Who is on call with you for the cutover night?", false],
  ["microphone", 19_400, 22_600, "Sam Whitlock is. He offered at the billing sync.", false],
  ["system", 24_000, 29_800, "Then the read-only window starts at ten in the evening on the twenty-first.", false],
  ["microphone", 24_150, 29_950, ECHO, true],
  ["system", 31_500, 34_800, "Do we know how long the final backfill takes?", false],
  ["microphone", 36_000, 41_500, "About twenty minutes on staging, so thirty minutes in production is safe.", false],
  [
    "system",
    43_000,
    49_600,
    "Fine. Decision: we cut over on the twenty-first, and Theo sends the cutover checklist to support tomorrow.",
    false
  ],
  ["microphone", 50_800, 54_300, "Will do. I'll post the checklist in the billing migration channel.", false],
  ["system", 55_500, 57_400, "Great. Thanks, all.", false]
]
const STORED: Line[] = LINES.map(([channel, startMs, endMs, text, echo], index) => ({
  seq: index + 1,
  channel,
  startMs,
  endMs,
  text,
  echo
}))
// Whatever the recording says, whole or in part, and the words that would give a meeting away: none may reach a log.
const SPOKEN = [
  ...EVENTS.map((event) => event.text),
  TITLE,
  "cutover",
  "dual-write",
  "backfill",
  "Whitlock",
  "read-only",
  "read only",
  "checklist",
  "invoice",
  "staging",
  "twenty",
  "Decision"
]

/** A whole core at a moment of the test's choosing, whose log is searched for the recording's words when the test finishes. */
async function meetingCore(options: TestCoreOptions = {}, temp?: TempHome): Promise<TestCore> {
  const testCore = await ownTestCore({ clock: new FakeClock(START), ...options }, temp)
  onTestFinished(() => testCore.platform.logger.assertNoContent(SPOKEN))
  return testCore
}

/** Has the test's own connection hear the session's events, and keeps each as it arrives. */
async function listening({ client }: TestCore) {
  const heard: { event: EventName; params: Record<string, unknown> }[] = []
  for (const event of SESSION_EVENTS) client.on(event, (params) => void heard.push({ event, params }))
  await client.subscribe(SESSION_EVENTS)
  return heard
}

function said({ kind, channel, text, startMs, endMs }: RecordedEvent): Said {
  return { kind, channel, text, startMs, endMs }
}

/**
 * Sends recorded events at their recorded times: the clock is moved to each one's moment first, which lets every wait
 * of the session that ends before then run out, exactly as it would have by that moment.
 */
async function replay({ client, platform }: TestCore, events: RecordedEvent[] = EVENTS): Promise<void> {
  const began = platform.clock.monotonic()
  for (const event of events) {
    platform.clock.advance(event.atMs - (platform.clock.monotonic() - began))
    await client.call("session.transcriptEvent", said(event))
  }
}

/**
 * Lets a core's background work go on, one job each time its clock lets it, until nothing is queued. The clock moves `restMs` at
 * each look, which is none unless a meeting's rest is in the way: that rest follows each job taken while a meeting is live.
 */
async function settled({ client, platform }: TestCore, restMs = 0): Promise<void> {
  for (;;) {
    const { pending, running } = (await client.call("health", {})).jobs
    if (pending + running === 0) return
    platform.clock.advance(restMs)
    await eventLoopTurn()
  }
}

/**
 * Lets a core empty its database's log file of what it has just erased, and do what else is queued: the wait the core
 * leaves after an erasure runs out on its clock, and its background work goes on until nothing is queued.
 */
async function logEmptied(testCore: TestCore): Promise<void> {
  testCore.platform.clock.advance(TRUNCATE_QUIET_MS)
  await settled(testCore)
}

/** A connection of the test's own to a running core's database, opened the way the core opens its own. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** What the log, the chunks and the meetings tables hold of the user's own meetings. */
function heldOfMeetings(db: Db) {
  return {
    meetings: db.all("SELECT id FROM meeting"),
    lines: db.all("SELECT seq FROM meeting_segment"),
    events: db.all<{ op: string; payload: string | null }>(
      "SELECT op, payload_json AS payload FROM source_event WHERE source = 'meeting' ORDER BY seq"
    ),
    chunks: db.all("SELECT c.rowid FROM chunk c JOIN source_account a ON a.id = c.account_id WHERE a.source = 'meeting'")
  }
}

/** Shows an event as a few words: a state, a change of the meetings, words in progress or a stored line. */
function shown({ event, params }: { event: EventName; params: Record<string, unknown> }): string {
  if (event === "session.state") return `state ${String(params.state)}:${String(params.reason)}`
  if (event === "meetings.changed") return "meetings changed"
  if (event === "session.notice") return `notice ${String(params.code)}:${String(params.channel)}`
  const echo = params.echo === true ? " echo" : ""
  return params.final === true ? `line ${String(params.seq)} ${String(params.channel)}${echo}` : `words ${String(params.channel)}${echo}`
}

describe("a recorded session replayed at its recorded times", () => {
  /** A core that has just been played the whole recording as a meeting that is kept, with what the session told on the way. */
  async function replayed() {
    const testCore = await meetingCore()
    const heard = await listening(testCore)
    const { meetingId } = await testCore.client.call("session.start", { title: TITLE, source: "transcript" })
    await replay(testCore)
    const finished = await testCore.client.call("session.finish", {})
    return { ...testCore, heard, meetingId, finished }
  }

  test("stores the lines it comes to, in the order they were said, with the microphone's echo of the other side marked", async () => {
    const { client, platform, meetingId, finished } = await replayed()

    const got = await client.call("meetings.get", { meetingId })

    expect(finished).toEqual({ meetingId, lines: 11 })
    expect(got.lines).toEqual(STORED)
    expect(got.lines.filter((line) => line.echo).map((line) => line.text)).toEqual([ECHO])
    expect(got.meeting).toEqual({
      meetingId,
      title: TITLE,
      startedAt: new Date(START).toISOString(),
      endedAt: new Date(platform.clock.now()).toISOString(),
      status: "finished",
      keep: true,
      lines: 11
    })
  })

  test("tells of the session starting, then of words in progress and each line as it is stored, then of the session finishing and going idle", async () => {
    const { heard, meetingId } = await replayed()

    expect(heard.map(shown)).toEqual([
      "state starting:start",
      "state live:start",
      "meetings changed",
      "words system",
      "words system",
      "line 1 system",
      "words microphone",
      "words microphone",
      "line 2 microphone",
      "words system",
      "line 3 system",
      "words microphone",
      "line 4 microphone",
      "words system",
      "words microphone echo",
      "words system",
      "words microphone echo",
      "line 5 system",
      // The other side has gone on speaking by the time the microphone's echo of their last line is finished.
      "words system",
      "line 6 microphone echo",
      "line 7 system",
      "words microphone",
      "words microphone",
      "line 8 microphone",
      "words system",
      "words system",
      "line 9 system",
      "words microphone",
      "line 10 microphone",
      "words system",
      "line 11 system",
      "state finishing:finish",
      "state idle:finish",
      "meetings changed"
    ])
    expect(new Set(heard.map(({ params }) => params.meetingId ?? meetingId))).toEqual(new Set([meetingId]))
    const lines = heard.filter(({ event, params }) => event === "session.transcript" && params.final === true)
    expect(lines.map(({ params }) => params)).toEqual(STORED.map((line) => ({ meetingId, final: true, ...line })))
  })

  test("leaves a meeting that is listed, and that the next session cannot be confused with", async () => {
    const { client, meetingId } = await replayed()

    const listed = await client.call("meetings.list", {})

    expect(listed.meetings).toMatchObject([{ meetingId, title: TITLE, status: "finished", keep: true, lines: 11 }])
    expect(await client.call("session.get", {})).toEqual({ state: "idle", meetingId: null })
    expect(await client.call("health", {})).toMatchObject({ session: "idle" })
  })

  test("can be searched once its lines are derived: a question about the meeting finds the line, in a chunk that cites the meeting", async () => {
    const testCore = await replayed()
    const { client, meetingId } = testCore
    await settled(testCore)

    const { hits } = await client.call("search.query", { query: "who is on call for the cutover night" })
    const opened = await client.call("search.open", { chunkId: hits[0]?.chunkId ?? "" })

    expect(hits[0]).toMatchObject({
      source: "meeting",
      unitKind: "meeting",
      title: `${TITLE}, 2026-11-18`,
      url: null,
      visibility: "private",
      legs: ["keyword"]
    })
    expect(opened.text).toContain("Them (0:15): Good. Who is on call with you for the cutover night?\nYou (0:19): Sam Whitlock is.")
    expect(opened.spans.map((span) => span.objectId)).toEqual([1, 2, 3, 4, 5, 7].map((seq) => `transcript_segment:${meetingId}/${seq}`))
    expect(opened.spans.every((span) => span.current)).toBe(true)
  })

  test("keeps the echo out of the search: the words are found once, as the other side said them", async () => {
    const testCore = await replayed()
    const { client } = testCore
    await settled(testCore)

    const { hits } = await client.call("search.query", { query: "read-only window ten in the evening", limit: 50 })
    const texts = await Promise.all(hits.map(async (hit) => (await client.call("search.open", { chunkId: hit.chunkId })).text))

    expect(texts.join("\n")).toContain("Them (0:24): Then the read-only window starts at ten in the evening on the twenty-first.")
    expect(texts.join("\n")).not.toContain("twenty first")
    expect(await client.call("sources.list", {})).toMatchObject({
      accounts: [{ accountId: "meetings", source: "meeting", label: "Meetings", status: "connected", events: 10, chunks: 2, failures: 0 }]
    })
  })
})

describe("a meeting in which the other side answers at once", () => {
  // Each answer is finished within the second its question still waits for the echo filter, and so is stored before it.
  const QUICK: RecordedEvent[] = [
    {
      atMs: 4_600,
      kind: "final",
      channel: "microphone",
      text: "Are we still cutting over on the twenty-first?",
      startMs: 1_000,
      endMs: 4_000
    },
    { atMs: 5_300, kind: "final", channel: "system", text: "Yes, the twenty-first stands.", startMs: 4_200, endMs: 4_700 },
    { atMs: 8_600, kind: "final", channel: "microphone", text: "And who is on call that night?", startMs: 6_000, endMs: 8_000 },
    { atMs: 9_500, kind: "final", channel: "system", text: "Sam Whitlock.", startMs: 8_200, endMs: 8_900 }
  ]

  test("is numbered in the order it was said, so what a search finds of it reads each answer after its question", async () => {
    const testCore = await meetingCore()
    const { client } = testCore
    const heard = await listening(testCore)
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "transcript" })
    await replay(testCore, QUICK)
    await client.call("session.finish", {})
    // The last line was stored while the meeting was live: the rest that followed is still under way.
    await settled(testCore, MEETING_REST_MS)

    const got = await client.call("meetings.get", { meetingId })
    const { hits } = await client.call("search.query", { query: "who is on call that night" })
    const opened = await client.call("search.open", { chunkId: hits[0]?.chunkId ?? "" })

    expect(got.lines.map(({ seq, channel, startMs }) => [seq, channel, startMs])).toEqual([
      [1, "microphone", 1_000],
      [2, "system", 4_200],
      [3, "microphone", 6_000],
      [4, "system", 8_200]
    ])
    // Each answer was stored, and told of, before its question, under the higher number.
    expect(heard.filter(({ params }) => params.final === true).map(({ params }) => params.seq)).toEqual([2, 1, 4, 3])
    expect(opened.text).toBe(
      [
        "You (0:01): Are we still cutting over on the twenty-first?",
        "Them (0:04): Yes, the twenty-first stands.",
        "You (0:06): And who is on call that night?",
        "Them (0:08): Sam Whitlock."
      ].join("\n")
    )
  })
})

describe("a session that takes audio", () => {
  const SAMPLES_PER_MS = AUDIO_SAMPLE_RATE_HZ / 1000
  const FRAME_SAMPLES = 20 * SAMPLES_PER_MS
  // The capture's sample clock was running long before the meeting began.
  const FIRST_SAMPLE = 480_000
  const QUESTION = "Who is on call for the cutover night"
  const ANSWER = "Sam Whitlock is"

  /** A channel's audio from one moment of the meeting to another, in frames of 20 ms whose samples count up from a base. */
  function frames(channel: 0 | 1, fromMs: number, toMs: number, base: number) {
    const cut = []
    for (let ms = fromMs; ms < toMs; ms += 20) {
      const samples = Int16Array.from({ length: FRAME_SAMPLES }, (_, index) => base + ((ms * SAMPLES_PER_MS + index) % 10_000))
      cut.push({ channel, firstSample: FIRST_SAMPLE + ms * SAMPLES_PER_MS, samples })
    }
    return cut
  }

  function joined(parts: Int16Array[]): number[] {
    return parts.flatMap((part) => [...part])
  }

  test("has the provider hear every sample of both channels exactly once, and tells of what it heard with times on the meeting's clock", async () => {
    // The first stream to open is the system's, whose audio comes first; the microphone's begins a second later.
    const stt = new ScriptedStt({
      scripts: [
        [{ fromSample: 100 * SAMPLES_PER_MS, toSample: 1_000 * SAMPLES_PER_MS, text: QUESTION, turnEnd: true }],
        [{ fromSample: 200 * SAMPLES_PER_MS, toSample: 800 * SAMPLES_PER_MS, text: ANSWER, turnEnd: true }]
      ]
    })
    const testCore = await meetingCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const { client, platform } = testCore
    const heard = await listening(testCore)
    const system = frames(1, 0, 2_000, 0)
    const microphone = frames(0, 1_000, 2_000, -20_000)

    const configured = (await client.call("health", {})).sttProvider
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "audio" })
    for (const [index, frame] of system.entries()) {
      client.sendAudio(frame)
      const own = microphone[index - 50]
      if (own !== undefined) client.sendAudio(own)
    }
    // The core serves a connection in order, so by this answer it has taken every frame sent before it.
    const during = await client.call("health", {})
    platform.clock.advance(ECHO_HOLD_MS)
    const finished = await client.call("session.finish", {})

    expect(configured).toBe("assemblyai")
    expect(during).toMatchObject({ sttProvider: "assemblyai", session: "live" })
    expect(stt.streams).toHaveLength(2)
    expect([...(stt.streams[0]?.samples ?? [])]).toEqual(joined(system.map((frame) => frame.samples)))
    expect([...(stt.streams[1]?.samples ?? [])]).toEqual(joined(microphone.map((frame) => frame.samples)))
    expect(stt.streams.map((stream) => stream.state)).toEqual(["finished", "finished"])
    const lines = heard.filter(({ event, params }) => event === "session.transcript" && params.final === true)
    expect(lines.map(({ params }) => params)).toEqual([
      { meetingId, seq: 1, channel: "system", text: QUESTION, final: true, startMs: 100, endMs: 1_000, echo: false },
      { meetingId, seq: 2, channel: "microphone", text: ANSWER, final: true, startMs: 1_200, endMs: 1_800, echo: false }
    ])
    expect(heard.filter(({ event, params }) => event === "session.transcript" && params.final === false).length).toBeGreaterThan(5)
    expect(finished).toEqual({ meetingId, lines: 2 })
    expect((await client.call("meetings.get", { meetingId })).lines).toMatchObject([
      { seq: 1, channel: "system", startMs: 100, endMs: 1_000, text: QUESTION },
      { seq: 2, channel: "microphone", startMs: 1_200, endMs: 1_800, text: ANSWER }
    ])
  })

  // Every sample of this audio is the same, so a stretch of it reads alike wherever in the audio it begins.
  const TONE = 0x5a3c
  const LOG_SCHEMA = z.array(z.record(z.string(), z.unknown()))

  /** A channel's audio from one moment of the meeting to another, in frames of 20 ms that hold nothing but the tone. */
  function tone(channel: 0 | 1, fromMs: number, toMs: number) {
    return frames(channel, fromMs, toMs, 0).map((frame) => ({ ...frame, samples: new Int16Array(FRAME_SAMPLES).fill(TONE) }))
  }

  /** A stretch of the tone as a file would hold it: its bytes, and the texts a log field or a column could carry them as. */
  function toneAsStored(): (string | Buffer)[] {
    const bytes = Buffer.from(new Int16Array(12).fill(TONE).buffer)
    const hex = bytes.toString("hex")
    // From its second group of four letters on, base64 of the tone reads the same wherever in the audio it began.
    return [bytes, bytes.toString("base64").slice(4, 20), hex, hex.toUpperCase(), new Int16Array(4).fill(TONE).join(",")]
  }

  test("leaves none of the audio behind: no file of the data folder holds it in any form, and no field of the log is long enough to", async () => {
    const { home, paths } = ownTempHome()
    const stt = new ScriptedStt()
    const clock = new FakeClock(START)
    const scripted = { hosts: [], create: () => stt }
    // The log is the core's own file in its data folder, as outside a test: the file a user hands on when something breaks.
    const core = await stoppedAfterTest(
      startCore({
        home: temporary(home),
        platform: { ...createTestPlatform({ clock, secrets: memorySecrets(STT_KEYS) }), logger: undefined },
        sttProviders: { assemblyai: scripted, deepgram: scripted }
      })
    )
    const client = await connectCore({ socketPath: core.socketPath, client: "zebra-client" })
    onTestFinished(() => client.close())
    await client.call("session.start", { title: TITLE, source: "audio" })
    for (const frame of tone(1, 0, 6_000)) client.sendAudio(frame)
    await client.call("session.get", {})

    // The stream fails while the session keeps the channel's last five seconds for the next one, and the audio goes on after a gap.
    stt.last().fail("unavailable", 1006)
    for (const frame of tone(1, 7_000, 7_100)) client.sendAudio(frame)
    await client.call("session.get", {})
    clock.advance(reconnectDelayMs(1))
    await client.call("session.finish", {})
    await core.stop()

    const records = LOG_SCHEMA.parse(logRecords(paths.coreLog))
    const texts = records.flatMap((record) => Object.values(record)).filter((value) => typeof value === "string")
    // The provider's streams are where the audio went, the second being sent again what the first had heard last.
    expect(stt.streams.map((stream) => [...new Set(stream.samples)])).toEqual([[TONE], [TONE]])
    expect(records.map((record) => `${String(record.scope)}/${String(record.event)}`)).toEqual(
      expect.arrayContaining(["live/stream_failed", "live/audio_gap"])
    )
    // The search reads what the files hold: it finds the name of what happened, in the log and nowhere else.
    expect(filesHolding(home, "stream_failed")).toEqual([path.join("logs", "core.log")])
    expect(toneAsStored().flatMap((stored) => filesHolding(home, stored))).toEqual([])
    // An identifier or a few words: twenty milliseconds of audio written as text are over eight hundred characters.
    expect(Math.max(...texts.map((text) => text.length))).toBeLessThan(100)
  })

  test("shows in usage.summary what its stream came to, open 60 s and sent 45 s of audio, at AssemblyAI's price for the time open, and still does once its meeting is erased", async () => {
    const { client, platform } = await meetingCore({ stt: new ScriptedStt(), secrets: memorySecrets(STT_KEYS) })
    const { meetingId } = await client.call("session.start", { source: "audio", keep: false })
    for (const frame of frames(1, 0, 45_000, 0)) client.sendAudio(frame)
    // The core serves a connection in order, so by this answer it has taken every frame sent before it.
    await client.call("session.get", {})
    platform.clock.advance(60_000)

    const during = await client.call("usage.summary", {})
    await client.call("session.finish", {})
    const after = await client.call("usage.summary", {})

    const row = {
      day: "2026-11-18",
      provider: "assemblyai",
      streams: 1,
      openMs: 60_000,
      audioMs: 45_000,
      costUsd: expect.closeTo(0.005, 12)
    }
    expect(during).toEqual({ usage: [], speech: [row] })
    expect(after).toEqual({ usage: [], speech: [row] })
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(JSON.stringify(after)).not.toContain(meetingId)
    expect(await client.call("usage.summary", { since: "2026-11-18T15:00:00.001Z" })).toEqual({ usage: [], speech: [] })
  })

  test("is paused, with a notice that says so, by a provider whose streams keep failing, and leaves no stream open to be billed", async () => {
    const stt = new ScriptedStt()
    const testCore = await meetingCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const { client, platform } = testCore
    const heard = await listening(testCore)
    const { meetingId } = await client.call("session.start", { source: "audio" })
    for (const frame of frames(1, 0, 100, 0)) client.sendAudio(frame)
    await client.call("session.get", {})

    for (const failures of [1, 2, 3, 4]) {
      stt.last().fail("unavailable", 1011)
      platform.clock.advance(reconnectDelayMs(failures))
    }
    stt.last().fail("unavailable", 1011)

    expect(await client.call("session.get", {})).toEqual({ state: "paused", meetingId })
    expect(heard.map(shown).slice(3)).toEqual([
      "notice stt_reconnecting:system",
      "notice stt_reconnecting:system",
      "notice stt_reconnecting:system",
      "notice stt_reconnecting:system",
      "notice stt_failed:system",
      "state paused:stt_failed",
      "meetings changed"
    ])
    expect(stt.streams.map((stream) => stream.state)).toEqual(["failed", "failed", "failed", "failed", "failed"])
    expect((await client.call("meetings.get", { meetingId })).meeting.status).toBe("paused")
    expect(await client.call("health", {})).toMatchObject({ session: "paused" })
  })

  test("is paused at once, with the notice for a key, by a provider that refuses the key", async () => {
    const stt = new ScriptedStt()
    const testCore = await meetingCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const { client } = testCore
    const heard = await listening(testCore)
    await client.call("session.start", { source: "audio" })
    for (const frame of frames(0, 0, 100, 0)) client.sendAudio(frame)
    await client.call("session.get", {})

    stt.last().fail("auth", 401)

    expect(await client.call("session.get", {})).toMatchObject({ state: "paused" })
    expect(heard.map(shown).slice(3)).toEqual(["notice stt_auth:microphone", "state paused:stt_auth", "meetings changed"])
    expect(stt.streams).toHaveLength(1)
  })

  test("is paused, with the notice for a key that changed, once the key its provider was built with is forgotten: no stream stays open, and none is opened", async () => {
    const stt = new ScriptedStt()
    const testCore = await meetingCore({ stt, secrets: memorySecrets({ "assemblyai.apiKey": STT_KEYS["assemblyai.apiKey"] }) })
    const { client, platform } = testCore
    const heard = await listening(testCore)
    const { meetingId } = await client.call("session.start", { source: "audio" })
    for (const frame of [...frames(0, 0, 100, 0), ...frames(1, 0, 100, 0)]) client.sendAudio(frame)
    await client.call("session.get", {})

    await client.call("secrets.set", { name: "assemblyai.apiKey", value: null })
    platform.clock.advance(reconnectDelayMs(1))

    expect(await client.call("session.get", {})).toEqual({ state: "paused", meetingId })
    expect(heard.map(shown).slice(3)).toEqual([
      "notice stt_key_changed:microphone",
      "notice stt_key_changed:system",
      "state paused:stt_key_changed",
      "meetings changed"
    ])
    expect(stt.streams.map((stream) => stream.state)).toEqual(["finished", "finished"])
    expect((await client.call("meetings.get", { meetingId })).meeting.status).toBe("paused")
    // Nothing takes the place of the key that is gone: the meeting waits, paused, for one to be set.
    await expect(client.call("session.resume", {})).rejects.toMatchObject({ code: "not_configured" })
    expect(await client.call("health", {})).toMatchObject({ sttProvider: null, session: "paused" })
  })

  test("is paused the same way once that key is replaced by another, and builds its provider again when it is resumed", async () => {
    const stt = new ScriptedStt()
    const testCore = await meetingCore({ stt, secrets: memorySecrets({ "assemblyai.apiKey": STT_KEYS["assemblyai.apiKey"] }) })
    const { client, platform } = testCore
    const built = (): number => platform.logger.records.filter((record) => record.event === "stt_provider_built").length
    const { meetingId } = await client.call("session.start", { source: "audio" })
    for (const frame of frames(1, 0, 100, 0)) client.sendAudio(frame)
    await client.call("session.get", {})

    await client.call("secrets.set", { name: "assemblyai.apiKey", value: "made-up-okapi-key-5555555555" })
    const paused = await client.call("session.get", {})
    await client.call("session.resume", {})
    for (const frame of frames(1, 200, 300, 0)) client.sendAudio(frame)

    expect(paused).toEqual({ state: "paused", meetingId })
    expect(await client.call("session.get", {})).toEqual({ state: "live", meetingId })
    expect(stt.streams.map((stream) => stream.state)).toEqual(["finished", "open"])
    expect(built()).toBe(2)
  })

  // The shell hands a core every key again whenever it has reached it, and a meeting must not stop for that.
  test("stays live when the key is set to the value it has, and when the key of another provider or of a model changes", async () => {
    const stt = new ScriptedStt()
    const testCore = await meetingCore({ stt, secrets: memorySecrets(STT_KEYS) })
    const { client } = testCore
    const heard = await listening(testCore)
    const { meetingId } = await client.call("session.start", { source: "audio" })
    for (const frame of frames(1, 0, 100, 0)) client.sendAudio(frame)
    await client.call("session.get", {})

    await client.call("secrets.set", { name: "assemblyai.apiKey", value: STT_KEYS["assemblyai.apiKey"] })
    await client.call("secrets.set", { name: "deepgram.apiKey", value: null })
    await client.call("secrets.set", { name: "openai.apiKey", value: "made-up-okapi-key-5555555555" })

    expect(await client.call("session.get", {})).toEqual({ state: "live", meetingId })
    expect(heard.map(shown).slice(3)).toEqual([])
    expect(stt.streams.map((stream) => stream.state)).toEqual(["open"])
  })

  test("is refused with not_configured while the core holds no key, and names the keys that would do", async () => {
    const { client } = await meetingCore({ stt: new ScriptedStt() })

    await expect(client.call("session.start", { source: "audio" })).rejects.toMatchObject({
      name: "RpcError",
      code: "not_configured",
      message: "no key is set for speech-to-text: set assemblyai.apiKey or deepgram.apiKey",
      details: { secrets: ["assemblyai.apiKey", "deepgram.apiKey"] }
    })

    expect(await client.call("health", {})).toMatchObject({ sttProvider: null, session: "idle" })
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
  })

  test("is refused naming the key of the provider the settings choose, whatever key the core holds for the other, and starts once that key is set", async () => {
    const { client } = await meetingCore({
      stt: new ScriptedStt(),
      secrets: memorySecrets({ "assemblyai.apiKey": STT_KEYS["assemblyai.apiKey"] })
    })
    await client.call("settings.update", { changes: { "stt.provider": "deepgram" } })

    const refusal = await client.call("session.start", { source: "audio" }).catch((err: unknown) => err)
    await client.call("secrets.set", { name: "deepgram.apiKey", value: STT_KEYS["deepgram.apiKey"] })

    expect(refusal).toMatchObject({ code: "not_configured", message: "no key is set for speech-to-text: set deepgram.apiKey" })
    expect(await client.call("session.start", { source: "audio" })).toEqual({ meetingId: expect.any(String) })
    expect(await client.call("health", {})).toMatchObject({ sttProvider: "deepgram", session: "live" })
  })
})

describe("what a window may ask of the session", () => {
  test("is to read it and keep the meetings: running it is for the client that feeds it, and saying what was heard for one that did its own listening", () => {
    expect(WINDOW_METHODS.filter((method) => method.startsWith("session."))).toEqual(["session.get"])
    expect(WINDOW_METHODS.filter((method) => method.startsWith("meetings."))).toEqual(["meetings.list", "meetings.get", "meetings.delete"])
    expect(WINDOW_METHODS).not.toContain("session.transcriptEvent")
  })

  test("leaves out where audio is sent: a core refuses that setting from settings.update, and takes it from settings.set", async () => {
    const { core, client } = await meetingCore()
    const peer = await greetedPeer(core.socketPath)
    const local = { deepgram: "ws://127.0.0.1:8765/v1/listen" }

    const fromWindow = await peer.request(1, "settings.update", { changes: { "stt.endpoints": local } })
    const fromShell = await client.call("settings.set", { changes: { "stt.endpoints": local } })

    expect(WINDOW_SETTING_KEYS).not.toContain("stt.endpoints")
    expect(SETTINGS["stt.endpoints"].window).toBe(false)
    expect(fromWindow).toMatchObject({ error: { data: { code: "invalid_params" } } })
    expect(fromShell.settings["stt.endpoints"]).toEqual(local)
  })
})

describe("a time a client gives for words it heard itself", () => {
  const SAID = { kind: "final", channel: "system", text: "Who is on call for the cutover night?" }

  test("is refused when it lies more than a day into the session, so a meeting that is carried on afterwards stays readable", async () => {
    const testCore = await meetingCore()
    const { core, client } = testCore
    const heard = await listening(testCore)
    // A client of the test's own, which sends what the typed client would not let out.
    const peer = await greetedPeer(core.socketPath)
    const started = (await peer.request(1, "session.start", { title: TITLE, source: "transcript" })) as { result: { meetingId: string } }
    const { meetingId } = started.result

    const farOff = await peer.request(2, "session.transcriptEvent", { ...SAID, startMs: 0, endMs: Number.MAX_SAFE_INTEGER })
    const pastADay = await peer.request(3, "session.transcriptEvent", { ...SAID, startMs: 0, endMs: 86_400_001 })
    const atADay = await peer.request(4, "session.transcriptEvent", { ...SAID, startMs: 86_399_000, endMs: 86_400_000 })
    peer.close()
    while ((await client.call("session.get", {})).state !== "idle") await eventLoopTurn()
    await client.call("session.start", { source: "transcript", continues: meetingId })
    await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: "Sam Whitlock is.", startMs: 10, endMs: 20 })
    const finished = await client.call("session.finish", {})

    for (const refused of [farOff, pastADay]) expect(refused).toMatchObject({ error: { data: { code: "invalid_params" } } })
    expect(atADay).toMatchObject({ result: {} })
    expect(finished).toEqual({ meetingId, lines: 2 })
    expect((await client.call("meetings.get", { meetingId })).lines).toMatchObject([
      { seq: 1, startMs: 86_399_000, endMs: 86_400_000 },
      { seq: 2, startMs: 86_400_010, endMs: 86_400_020, text: "Sam Whitlock is." }
    ])
    // Each stored line was told of, the one of the session that carried the meeting on with its time in the meeting.
    expect(heard.filter(({ params }) => params.final === true).map(({ params }) => [params.seq, params.endMs])).toEqual([
      [1, 86_400_000],
      [2, 86_400_020]
    ])
    expect(testCore.platform.logger.records.filter((record) => record.level === "error")).toEqual([])
  })
})

describe("a meeting that is not kept", () => {
  test("is told of line by line while it runs, and leaves nothing in the database, the event log or the search once it is finished", async () => {
    const testCore = await meetingCore()
    const { client } = testCore
    const db = ownConnection(testCore)
    const heard = await listening(testCore)
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "transcript", keep: false })
    await replay(testCore)
    const whileItRan = { got: await client.call("meetings.get", { meetingId }), held: heldOfMeetings(db) }

    const finished = await client.call("session.finish", {})
    await logEmptied(testCore)

    expect(heard.filter(({ params }) => params.final === true).map(({ params }) => params.text)).toEqual(STORED.map((line) => line.text))
    expect(whileItRan.got.meeting).toMatchObject({ status: "live", keep: false })
    expect(whileItRan.got.lines).toEqual(STORED)
    // The log and the search never held it: only the meeting's own rows did, for as long as it ran.
    expect(whileItRan.held).toMatchObject({ meetings: [{ id: meetingId }], events: [], chunks: [] })
    expect(finished).toEqual({ meetingId, lines: 11 })
    expect(heldOfMeetings(db)).toEqual({ meetings: [], lines: [], events: [], chunks: [] })
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(await client.call("search.query", { query: "who is on call for the cutover night" })).toMatchObject({ hits: [] })
    expect(await client.call("sources.list", {})).toEqual({ accounts: [] })
    await expect(client.call("meetings.get", { meetingId })).rejects.toMatchObject({ code: "not_found" })
  })
})

describe("meetings.delete of a meeting that was kept", () => {
  test("takes its lines out of the database and out of the search, and erases what its events held", async () => {
    const testCore = await meetingCore()
    const { client } = testCore
    const db = ownConnection(testCore)
    const changed: string[] = []
    client.on("meetings.changed", ({ meetingId }) => void changed.push(meetingId))
    await client.subscribe(["meetings.changed"])
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "transcript" })
    await replay(testCore)
    await client.call("session.finish", {})
    await settled(testCore)
    const query = { query: "who is on call for the cutover night" }
    const before = { hits: (await client.call("search.query", query)).hits.length, held: heldOfMeetings(db) }

    expect(await client.call("meetings.delete", { meetingId })).toEqual({})
    await logEmptied(testCore)

    expect(before.hits).toBeGreaterThan(0)
    expect(before.held).toMatchObject({
      meetings: [{ id: meetingId }],
      lines: { length: 11 },
      events: { length: 10 },
      chunks: { length: 2 }
    })
    const after = heldOfMeetings(db)
    expect({ ...after, events: after.events.length }).toEqual({ meetings: [], lines: [], events: 20, chunks: [] })
    expect(after.events.map((event) => event.op)).toEqual([...Array<string>(10).fill("upsert"), ...Array<string>(10).fill("tombstone")])
    expect(after.events.every((event) => event.payload === null)).toBe(true)
    expect(await client.call("search.query", query)).toMatchObject({ hits: [] })
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(await client.call("sources.list", {})).toMatchObject({ accounts: [{ accountId: "meetings", events: 20, chunks: 0 }] })
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
    // The meeting began, ended and was erased.
    expect(changed).toEqual([meetingId, meetingId, meetingId])
  })
})

// The clock of these cores stands still once a meeting is erased, so the background work never gets its turn after that:
// what the call left in the chunks and the full-text index when it was answered is what a core that stops then leaves there.
// The one job it leaves queued is the emptying of the database's log file, which a core that stops does as it closes the database.
describe("a meeting of many units that is erased", () => {
  const SENTENCES = 80
  // Lines 1 to 80 lie in eleven units of eight numbers each: the first holds seven lines and the last one.
  const UNITS = 11

  /** Holds a meeting in which the other side says eighty sentences, and lets them all be cut into chunks; the session still runs. */
  async function heldLong(testCore: TestCore): Promise<string> {
    const { client } = testCore
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "transcript" })
    for (let sentence = 1; sentence <= SENTENCES; sentence++) {
      const text = `Sentence ${sentence} about the porcupine budget.`
      await client.call("session.transcriptEvent", {
        kind: "final",
        channel: "system",
        text,
        startMs: sentence * 1_000,
        endMs: sentence * 1_000 + 900
      })
    }
    // The meeting is live: the background work rests after each job that stores or cuts its lines.
    await settled(testCore, MEETING_REST_MS)
    onTestFinished(() => testCore.platform.logger.assertNoContent(["porcupine", "Sentence"]))
    return meetingId
  }

  /** What is left of the meeting the moment a call has been answered: in the tables, the full-text index, the search and the queue. */
  async function leftAtOnce({ client }: TestCore, db: Db) {
    return {
      held: heldOfMeetings(db),
      indexed: db.all("SELECT rowid FROM chunk_fts WHERE chunk_fts MATCH 'porcupine'"),
      hits: (await client.call("search.query", { query: "porcupine budget", limit: 50 })).hits,
      jobs: (await client.call("health", {})).jobs,
      queued: db.all("SELECT kind FROM job")
    }
  }

  const NOTHING = { held: { meetings: [], lines: [], chunks: [] }, indexed: [], hits: [] }
  const LOG_TO_EMPTY = { jobs: { pending: 1, running: 0, failed: 0 }, queued: [{ kind: TRUNCATE_LOG_JOB }] }

  test("by meetings.delete is out of the chunks, the full-text index and the search when the call is answered, with nothing of it left queued", async () => {
    const testCore = await meetingCore()
    const db = ownConnection(testCore)
    const meetingId = await heldLong(testCore)
    await testCore.client.call("session.finish", {})
    const before = await leftAtOnce(testCore, db)

    await testCore.client.call("meetings.delete", { meetingId })

    expect([before.held.chunks.length, before.indexed.length, before.hits.length]).toEqual([UNITS, UNITS, UNITS])
    expect(await leftAtOnce(testCore, db)).toMatchObject({ ...NOTHING, ...LOG_TO_EMPTY })
    db.exec("INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('integrity-check', 1)")
  })

  test("by session.discard is out of them when the call is answered too", async () => {
    const testCore = await meetingCore()
    const db = ownConnection(testCore)
    await heldLong(testCore)
    const before = await leftAtOnce(testCore, db)

    await testCore.client.call("session.discard", {})

    expect([before.held.chunks.length, before.indexed.length, before.hits.length]).toEqual([UNITS, UNITS, UNITS])
    expect(await leftAtOnce(testCore, db)).toMatchObject({ ...NOTHING, ...LOG_TO_EMPTY })
  })

  test("leaves nothing of its text for the core that starts next to find, when the core that erased it stops as soon as it has answered", async () => {
    const temp = ownTempHome()
    const first = await meetingCore({}, { ...temp, remove: () => {} })
    const meetingId = await heldLong(first)
    await first.client.call("session.finish", {})

    await first.client.call("meetings.delete", { meetingId })
    await first.core.stop()
    await first.client.closed

    const second = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)
    // The emptying the first core was asked for outlasted its stop, and was due when the second started: nothing is queued now.
    expect(await leftAtOnce(second, ownConnection(second))).toMatchObject({
      ...NOTHING,
      jobs: { pending: 0, running: 0, failed: 0 },
      queued: []
    })
  })
})

// What a core erases it overwrites in its database, and the log file beside the database holds the pages as they were
// until the core empties it, two seconds after the erasure.
describe("the files of a data folder once a meeting is erased", () => {
  const SAID = {
    pangolin: "The pangolin ledger closes on Friday.",
    axolotl: "The axolotl census moved to March.",
    capybara: "The capybara budget holds."
  }
  const LOG_FILE = path.join("db", "kuroko.db-wal")

  /** Holds a meeting in which the other side says one sentence, finishes it, and lets what is kept of it be cut into chunks. */
  async function held(testCore: TestCore, animal: keyof typeof SAID, keep = true): Promise<string> {
    const { client } = testCore
    const { meetingId } = await client.call("session.start", { title: `The ${animal} review`, source: "transcript", keep })
    await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: SAID[animal], startMs: 1_000, endMs: 1_900 })
    await client.call("session.finish", {})
    // The line was stored while the meeting was live: the rest that followed is still under way.
    if (keep) await settled(testCore, MEETING_REST_MS)
    onTestFinished(() => testCore.platform.logger.assertNoContent(Object.keys(SAID)))
    return meetingId
  }

  /** The files of a data folder that hold the name of one of the animals, which is in a meeting's title and in what was said. */
  function filesNaming(home: string, animals: (keyof typeof SAID)[] = ["pangolin", "axolotl", "capybara"]): string[] {
    return [...new Set(animals.flatMap((animal) => filesHolding(home, animal)))].sort()
  }

  test("hold nothing of a meeting that was not kept two seconds after it finished, and the log file holds it until then", async () => {
    const testCore = await meetingCore()
    const { client, platform, home } = testCore

    await held(testCore, "pangolin", false)
    platform.clock.advance(1_999)
    const early = { jobs: (await client.call("health", {})).jobs, files: filesNaming(home) }
    platform.clock.advance(1)
    await settled(testCore)

    expect(early.jobs).toEqual({ pending: 1, running: 0, failed: 0 })
    expect(early.files).toContain(LOG_FILE)
    expect(filesNaming(home)).toEqual([])
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
  })

  test("hold nothing of a meeting that was kept two seconds after meetings.delete, and what another meeting said where it was", async () => {
    const testCore = await meetingCore()
    const { client, home } = testCore
    const meetingId = await held(testCore, "pangolin")
    await held(testCore, "axolotl")
    const before = (await client.call("search.query", { query: "pangolin ledger" })).hits.length

    await client.call("meetings.delete", { meetingId })
    const early = filesNaming(home, ["pangolin"])
    await logEmptied(testCore)

    expect(before).toBe(1)
    expect(early).toContain(LOG_FILE)
    expect(filesNaming(home, ["pangolin"])).toEqual([])
    expect(filesNaming(home, ["axolotl"])).toContain(path.join("db", "kuroko.db"))
    expect((await client.call("search.query", { query: "axolotl census" })).hits).toHaveLength(1)
  })

  test("hold nothing of a meeting that was discarded, two seconds on", async () => {
    const testCore = await meetingCore()
    const { client, home } = testCore
    await client.call("session.start", { title: "The capybara review", source: "transcript" })
    await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: SAID.capybara, startMs: 1_000, endMs: 1_900 })
    await settled(testCore)
    onTestFinished(() => testCore.platform.logger.assertNoContent(Object.keys(SAID)))

    await client.call("session.discard", {})
    const early = filesNaming(home)
    await logEmptied(testCore)

    expect(early).toContain(LOG_FILE)
    expect(filesNaming(home)).toEqual([])
  })

  test("are emptied once for three meetings deleted a second apart, two seconds after the last of them", async () => {
    const testCore = await meetingCore()
    const { client, platform, home } = testCore
    const logBytes = (): number => fs.statSync(path.join(home, LOG_FILE)).size
    const meetings = [await held(testCore, "pangolin"), await held(testCore, "axolotl"), await held(testCore, "capybara")]
    const during: { jobs: unknown; log: number }[] = []

    for (const meetingId of meetings) {
      await client.call("meetings.delete", { meetingId })
      during.push({ jobs: (await client.call("health", {})).jobs, log: logBytes() })
      platform.clock.advance(1_000)
    }
    // A second has passed since the last deletion: the core waits one more.
    platform.clock.advance(999)
    const early = { jobs: (await client.call("health", {})).jobs, log: logBytes(), files: filesNaming(home) }
    platform.clock.advance(1)
    await settled(testCore)

    // One job waited through all three, and the log file was not emptied between them: it only grew.
    expect(during.map(({ jobs }) => jobs)).toEqual(meetings.map(() => ({ pending: 1, running: 0, failed: 0 })))
    expect(during.map(({ log }) => log)).toEqual([...during.map(({ log }) => log)].sort((a, b) => a - b))
    expect(early.jobs).toEqual({ pending: 1, running: 0, failed: 0 })
    expect(early.log).toBeGreaterThanOrEqual(during.at(-1)?.log ?? Infinity)
    expect(early.files).toContain(LOG_FILE)
    expect(logBytes()).toBeLessThan(early.log)
    expect(filesNaming(home)).toEqual([])
  })

  test("hold nothing of a meeting that was not kept once the core has stopped in the middle of it", async () => {
    const temp = ownTempHome()
    const { core, client, platform } = await meetingCore({}, { ...temp, remove: () => {} })
    onTestFinished(() => platform.logger.assertNoContent(Object.keys(SAID)))
    await client.call("session.start", { title: "The axolotl review", source: "transcript", keep: false })
    await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: SAID.axolotl, startMs: 1_000, endMs: 1_900 })
    const whileItRan = filesNaming(temp.home)

    await core.stop()
    await client.closed

    expect(whileItRan).toContain(LOG_FILE)
    expect({ files: filesNaming(temp.home), log: fs.existsSync(path.join(temp.home, LOG_FILE)) }).toEqual({ files: [], log: false })
  })

  test("hold nothing of a meeting erased by a core that stops before the two seconds are over: it empties the log file as it closes its database", async () => {
    const temp = ownTempHome()
    const first = await meetingCore({}, { ...temp, remove: () => {} })
    const meetingId = await held(first, "pangolin")
    await first.client.call("meetings.delete", { meetingId })
    const beforeTheStop = { jobs: (await first.client.call("health", {})).jobs, files: filesNaming(temp.home) }

    await first.core.stop()
    await first.client.closed
    const afterTheStop = { files: filesNaming(temp.home), log: fs.existsSync(path.join(temp.home, LOG_FILE)) }
    const second = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)

    expect(beforeTheStop.jobs).toEqual({ pending: 1, running: 0, failed: 0 })
    expect(beforeTheStop.files).toContain(LOG_FILE)
    expect(afterTheStop).toEqual({ files: [], log: false })
    // The request outlasted the stop, and the core that started next found it due: it had nothing left to empty.
    expect(await second.client.call("health", {})).toMatchObject({ jobs: { pending: 0, running: 0, failed: 0 } })
    expect(filesNaming(temp.home)).toEqual([])
  })
})

// The line is stored in its meeting first, and only then is the log asked to take it: a disk that is full refuses the larger write.
describe("a line that the event log refuses while its meeting stores it", () => {
  const REFUSED = "Sam Whitlock is on call for the cutover night."
  const REFUSE_EVENTS = "CREATE TRIGGER refuse_event BEFORE INSERT ON source_event BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"

  /** Holds a meeting of three lines, the second of which the log refuses, and leaves the log refusing when `refuseOn` says so. */
  async function heldWithRefusedLine(testCore: TestCore, db: Db, refuseOn: boolean) {
    const { client } = testCore
    const say = (text: string, startMs: number): Promise<unknown> =>
      client.call("session.transcriptEvent", { kind: "final", channel: "system", text, startMs, endMs: startMs + 900 })
    const { meetingId } = await client.call("session.start", { title: TITLE, source: "transcript" })
    await say("Dual-write is clean in production.", 1_000)
    db.exec(REFUSE_EVENTS)
    await say(REFUSED, 2_000)
    if (!refuseOn) db.exec("DROP TRIGGER refuse_event")
    await say("The final backfill takes twenty minutes.", 3_000)
    return { meetingId, finished: await client.call("session.finish", {}) }
  }

  /** The numbers of the meeting's lines that the log holds, in the order it took them. */
  function loggedLines(db: Db): unknown[] {
    return heldOfMeetings(db).events.map((event) => (JSON.parse(event.payload ?? "{}") as { seq?: number }).seq)
  }

  test("is taken into the log a minute later, and found by a search then, though the meeting has long finished", async () => {
    const testCore = await meetingCore()
    const { client, platform } = testCore
    const db = ownConnection(testCore)

    const { meetingId, finished } = await heldWithRefusedLine(testCore, db, false)
    const atTheEnd = loggedLines(db)
    platform.clock.advance(60_000)
    await settled(testCore)

    expect(finished).toEqual({ meetingId, lines: 3 })
    expect(atTheEnd).toEqual([1, 3])
    expect(loggedLines(db)).toEqual([1, 3, 2])
    expect((await client.call("search.query", { query: "who is on call for the cutover night" })).hits).toMatchObject([
      { source: "meeting", title: `${TITLE}, 2026-11-18` }
    ])
    expect(platform.logger.records.filter((record) => record.level === "error").map((record) => [record.event, record.fields.seq])).toEqual(
      [["line_handler_failed", 2]]
    )
  })

  test("is still owed to the log after the core has stopped, and is taken into it by the core that starts next", async () => {
    const temp = ownTempHome()
    const first = await meetingCore({}, { ...temp, remove: () => {} })
    const db = ownConnection(first)
    await heldWithRefusedLine(first, db, true)
    first.platform.clock.advance(60_000)
    await first.client.call("health", {})
    await first.core.stop()
    await first.client.closed
    const whenItStopped = loggedLines(db)
    db.exec("DROP TRIGGER refuse_event")

    const second = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)
    await settled(second)

    expect(whenItStopped).toEqual([1])
    expect(loggedLines(db).toSorted()).toEqual([1, 2, 3])
    expect((await second.client.call("search.query", { query: "who is on call for the cutover night" })).hits).toMatchObject([
      { source: "meeting" }
    ])
  })
})

describe("a core that stops in the middle of a meeting", () => {
  test("leaves a meeting that is kept interrupted, with every line it had stored, and tells whoever listens before their connections close", async () => {
    const temp = ownTempHome()
    const first = await meetingCore({}, { ...temp, remove: () => {} })
    const heard = await listening(first)
    const { meetingId } = await first.client.call("session.start", { title: TITLE, source: "transcript" })
    await replay(first, EVENTS.slice(0, 13))

    await first.core.stop()
    await first.client.closed

    const second = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)
    const got = await second.client.call("meetings.get", { meetingId })
    // The microphone's line of a moment before was still held for the echo filter: it was stored as the core stopped.
    expect(heard.map(shown).slice(-3)).toEqual(["line 4 microphone", "state idle:stop", "meetings changed"])
    expect(got.meeting).toMatchObject({ title: TITLE, status: "interrupted", endedAt: null, lines: 4 })
    expect(got.lines).toEqual(STORED.slice(0, 4))
    expect(first.platform.logger.records.filter((record) => record.level === "error")).toEqual([])
  })
})

describe("a core started on a folder whose last core died in the middle of a meeting", () => {
  /** A data folder in which a core died with a meeting live: both its lines are stored, and no event of them is in the log. */
  function folderWithLiveMeeting(keep: boolean) {
    const temp = ownTempHome()
    const clock = new FakeClock(START)
    const db = openStore({ paths: temp.paths, clock, logger: new MemoryLogger(), vecExtensionPath: null })
    insertMeeting(db, { id: "meeting-cut-short", title: TITLE, startedAt: new Date(START).toISOString(), keep })
    for (const [index, [channel, startMs, endMs, text, echo]] of LINES.slice(4, 6).entries()) {
      appendMeetingLine(db, {
        meetingId: "meeting-cut-short",
        seq: index + 1,
        channel,
        startMs,
        endMs,
        text,
        words: null,
        echo,
        createdAt: "2026-11-18T15:00:31.000Z"
      })
    }
    db.close()
    return temp
  }

  test("marks a meeting that was kept as interrupted, and takes into the event log the line that never reached it, so that it can be searched", async () => {
    const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, folderWithLiveMeeting(true))
    const { client, platform } = testCore
    await settled(testCore)

    const got = await client.call("meetings.get", { meetingId: "meeting-cut-short" })
    const { hits } = await client.call("search.query", { query: "read-only window" })

    expect(got.meeting).toMatchObject({ status: "interrupted", endedAt: null, lines: 2 })
    expect(heldOfMeetings(ownConnection(testCore)).events).toMatchObject([
      { op: "upsert", payload: expect.stringContaining("read-only window") }
    ])
    expect(hits).toMatchObject([{ source: "meeting", title: `${TITLE}, 2026-11-18` }])
    expect(platform.logger.records.filter((record) => record.scope === "live")).toEqual([
      { level: "info", scope: "live", event: "recovered", fields: { interrupted: 1, erased: 0 } }
    ])
  })

  test("erases a meeting that was not to be kept, of which the log never held anything, and two seconds on no file holds what was said", async () => {
    const temp = folderWithLiveMeeting(false)
    const leftByTheDead = filesHolding(temp.home, "read-only window")
    const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)
    await logEmptied(testCore)

    expect(leftByTheDead).toEqual([path.join("db", "kuroko.db")])
    expect(filesHolding(temp.home, "read-only window")).toEqual([])
    expect(heldOfMeetings(ownConnection(testCore))).toEqual({ meetings: [], lines: [], events: [], chunks: [] })
    expect(await testCore.client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(testCore.platform.logger.records.filter((record) => record.scope === "live")).toEqual([
      { level: "info", scope: "live", event: "recovered", fields: { interrupted: 0, erased: 1 } }
    ])
  })
})

// A start that migrates copies the database first, and a copy is kept until three later migrations have pruned it.
describe("a core started on such a folder by a build that brings a migration", () => {
  // Words that are in no other meeting, so that a single byte of them in a file gives the meeting away.
  const UNKEPT = {
    id: "meeting-unkept",
    title: "Zebrafinch retrospective",
    said: ["xylophonequartz stays between us", "marmaladewombat too"]
  }
  const KEPT = { id: "meeting-kept", title: "Okapi planning", said: ["the heronledger is due on Friday"] }
  // An answer prepared in the kept meeting and never shown, whose question holds a word of its own.
  const UNSHOWN = { id: "answer-unshown", question: "Who signed off the quokkaharbour budget?" }
  // Every schema since the one that brought the meetings, but this build's own: each is one a start can find and has to migrate.
  const OLDER_SCHEMAS = MIGRATIONS.map((migration) => migration.version).filter((version) => version >= 3 && version < MIGRATIONS.length)

  /**
   * A data folder whose database has an older schema, in which a core died with two meetings unfinished: one that was not
   * to be kept, and one that was. The rows are written as the migration that brought the meetings laid them out.
   */
  function olderFolderWithLiveMeetings(version: number): TempHome {
    const temp = ownTempHome()
    const migrations = MIGRATIONS.slice(0, version)
    const db = openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null, migrations })
    for (const [meeting, keep] of [
      [UNKEPT, 0],
      [KEPT, 1]
    ] as const) {
      db.run(
        "INSERT INTO meeting (id, title, started_at, status, keep) VALUES (?, ?, ?, 'live', ?)",
        meeting.id,
        meeting.title,
        AT_START,
        keep
      )
      for (const [index, text] of meeting.said.entries()) {
        db.run(
          `INSERT INTO meeting_segment (meeting_id, seq, channel, start_ms, end_ms, text, created_at)
           VALUES (?, ?, 'system', ?, ?, ?, ?)`,
          meeting.id,
          index + 1,
          index * 1_000,
          index * 1_000 + 900,
          text,
          AT_START
        )
      }
    }
    // Only a schema that tells an answer shown from one never shown can hold such an answer.
    if (db.get("SELECT 1 AS found FROM pragma_table_info('answer') WHERE name = 'shown_at'") !== undefined) {
      db.run(
        `INSERT INTO answer (id, meeting_id, asked_at, trigger, question, state, shown_at)
         VALUES (?, ?, ?, 'suggested', ?, 'not_recorded', NULL)`,
        UNSHOWN.id,
        KEPT.id,
        AT_START,
        UNSHOWN.question
      )
    }
    db.close()
    return temp
  }

  test.each(OLDER_SCHEMAS)(
    "erases a meeting that was not to be kept before it copies a database of schema %i, so that no backup holds any of it",
    async (version) => {
      const temp = olderFolderWithLiveMeetings(version)
      const before = filesHolding(temp.home, "xylophonequartz")

      const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)
      const { client, platform, core } = testCore
      const copies = fs.readdirSync(core.paths.backupsDir)
      const copy = openDatabase({
        file: path.join(core.paths.backupsDir, copies[0] ?? ""),
        vecExtensionPath: null,
        logger: new MemoryLogger()
      })
      onTestFinished(() => copy.close())
      onTestFinished(() => platform.logger.assertNoContent([UNKEPT.title, KEPT.title, ...UNKEPT.said, ...KEPT.said, "Zebrafinch"]))

      // The copy is the database as it was before the migration, but for the meeting that was never to be kept.
      expect(before).toEqual(["db/kuroko.db"])
      expect(copies).toHaveLength(1)
      expect(copy.get("PRAGMA user_version")).toEqual({ user_version: version })
      expect(copy.all("SELECT id, status FROM meeting")).toEqual([{ id: KEPT.id, status: "live" }])
      expect(copy.all("SELECT DISTINCT meeting_id FROM meeting_segment")).toEqual([{ meeting_id: KEPT.id }])
      for (const words of ["Zebrafinch", "xylophonequartz", "marmaladewombat", "quokkaharbour"]) {
        expect(filesHolding(temp.home, words)).toEqual([])
      }
      expect(filesHolding(temp.home, "heronledger")).toContain(path.join("backups", copies[0] ?? ""))
      // The core that serves has both settled: the one erased, the other left interrupted for a session to carry on in.
      expect((await client.call("meetings.list", {})).meetings).toMatchObject([{ meetingId: KEPT.id, status: "interrupted", lines: 1 }])
      expect(heldOfMeetings(ownConnection(testCore))).toMatchObject({ meetings: [{ id: KEPT.id }], lines: [{ seq: 1 }] })
      expect(
        platform.logger.records
          .filter(({ event }) => ["unkept_meetings_erased", "recovered"].includes(event))
          .map(({ scope, event, fields }) => ({ scope, event, fields }))
      ).toEqual([
        { scope: "core", event: "unkept_meetings_erased", fields: { meetings: 1 } },
        { scope: "live", event: "recovered", fields: { interrupted: 1, erased: 0 } }
      ])
    }
  )

  test.each(OLDER_SCHEMAS)(
    "marks for the backups the meeting it erased before the copy of a database of schema %i, and each migration that erases",
    async (version) => {
      const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, olderFolderWithLiveMeetings(version))
      const at = new Date(START + 600_000).toISOString()

      // The meeting, and each migration the start ran that erases: the record's own on a folder older than it, and any later one.
      const erasures = 1 + MIGRATIONS.filter((migration) => migration.version > version && migration.erases === true).length
      expect(readBackupState(ownConnection(testCore))).toEqual({
        startedAt: at,
        erasures,
        rewrittenThrough: 0,
        erasedAt: at,
        owedSince: at
      })
    }
  )

  test("marks only the migrations that erase when a start that migrates finds no meeting to erase", async () => {
    // The schema before the record's own migration, which erases: the start then marks at least one, whatever migrations follow.
    const version = MIGRATIONS.findIndex((migration) => migration.name === "backup_state")
    const temp = ownTempHome()
    const migrations = MIGRATIONS.slice(0, version)
    openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null, migrations }).close()

    const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)

    const erasures = MIGRATIONS.filter((migration) => migration.version > version && migration.erases === true).length
    expect(readBackupState(ownConnection(testCore))?.erasures).toBe(erasures)
  })

  test("marks for the backups an answer prepared and never shown that it erased before the copy, as it marks a meeting", async () => {
    // The schema before the record of erasures, which tells an answer shown from one never shown; no meeting is left unkept.
    const version = MIGRATIONS.findIndex((migration) => migration.name === "backup_state")
    const temp = ownTempHome()
    const migrations = MIGRATIONS.slice(0, version)
    const db = openStore({ paths: temp.paths, clock: new FakeClock(START), logger: new MemoryLogger(), vecExtensionPath: null, migrations })
    db.run("INSERT INTO meeting (id, title, started_at, status, keep) VALUES (?, ?, ?, 'finished', 1)", KEPT.id, KEPT.title, AT_START)
    db.run(
      `INSERT INTO answer (id, meeting_id, asked_at, trigger, question, state, shown_at)
       VALUES (?, ?, ?, 'suggested', ?, 'not_recorded', NULL)`,
      UNSHOWN.id,
      KEPT.id,
      AT_START,
      UNSHOWN.question
    )
    db.close()

    const testCore = await meetingCore({ clock: new FakeClock(START + 600_000) }, temp)

    // The answer, and each migration the start ran that erases.
    const erasures = 1 + MIGRATIONS.filter((migration) => migration.version > version && migration.erases === true).length
    expect(readBackupState(ownConnection(testCore))?.erasures).toBe(erasures)
    expect(ownConnection(testCore).all("SELECT id FROM answer")).toEqual([])
  })
})
