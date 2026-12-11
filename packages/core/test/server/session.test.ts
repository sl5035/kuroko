import { AUDIO_SAMPLE_RATE_HZ, encodeAudioFrame } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { MAX_STREAM_FAILURES, reconnectDelayMs } from "../../src/live/session"
import type { SttProvider } from "../../src/live/stt/types"
import { TRUNCATE_LOG_JOB } from "../../src/ingest/truncate"
import { ensureEntity, recomputeKey } from "../../src/ledger/facts"
import { HANDSHAKE_TIMEOUT_MS, HandshakeTimeoutError } from "../../src/platform/websockets"
import { insertClaim, meetingLines, MEETINGS_ACCOUNT, readAccount, readMeeting, type FactKey } from "../../src/store/index"
import { ScriptedStt } from "../../src/testing/index"
import { ACCOUNT, at, storedEvents } from "../ingest/support"
import { said } from "../ledger/support"
import { audioOf } from "../live/stt/support"
import {
  errorOf,
  eventLoopTurn,
  eventOf,
  greetedPeer,
  listeningPeer,
  liveParts,
  type Peer,
  serveLive,
  STT_KEYS,
  successOf
} from "./support"

const TITLE = "Heron census review"
const QUESTION = "Who is on call for the heron census?"
const ANSWER = "The okapi team is, until Friday."
const IDLE = { state: "idle", meetingId: null }
const SESSION_EVENTS = ["session.state", "session.transcript", "session.notice", "meetings.changed"] as const
const FRAME_SAMPLES = AUDIO_SAMPLE_RATE_HZ / 50

/** Starts a session on a connection and returns the id of its meeting. */
async function start(peer: Peer, params: object = { source: "transcript" }): Promise<string> {
  const answer = await peer.request("start", "session.start", params)
  if (typeof answer !== "object" || answer === null || !("result" in answer))
    throw new Error(`session.start was refused: ${JSON.stringify(answer)}`)
  const { meetingId } = answer.result as { meetingId: string }
  return meetingId
}

/** A finished line a client heard itself, on the system channel unless told otherwise. */
function line(text: string, startMs: number, endMs: number, channel = "system"): object {
  return { kind: "final", channel, text, startMs, endMs }
}

/** The next so many messages to arrive on a connection. */
async function next(peer: Peer, count: number): Promise<unknown[]> {
  const messages: unknown[] = []
  for (let index = 0; index < count; index++) messages.push(await peer.nextJson())
  return messages
}

/** The session and meetings methods on a socket, with one connection to call them and another that hears every event of the session. */
async function serving(options: Parameters<typeof serveLive>[0] = {}) {
  const served = await serveLive(options)
  const peer = await greetedPeer(served.socketPath)
  const listener = await listeningPeer(served.socketPath, [...SESSION_EVENTS])
  return { ...served, db: served.bench.db, clock: served.bench.clock, peer, listener }
}

describe("session.start", () => {
  test("stores a meeting as live before it answers with its id, and tells of the session starting, then live, then of the new meeting", async () => {
    const { db, peer, listener } = await serving()

    const answer = await peer.request(1, "session.start", { title: TITLE, source: "transcript" })

    const [meeting] = db.all<{ id: string }>("SELECT id FROM meeting")
    const meetingId = meeting?.id ?? ""
    expect(answer).toEqual(successOf(1, { meetingId }))
    expect(readMeeting(db, meetingId)).toEqual({
      id: meetingId,
      title: TITLE,
      startedAt: at(0),
      endedAt: null,
      status: "live",
      keep: true,
      lines: 0
    })
    expect(await next(listener, 3)).toEqual([
      eventOf("session.state", { state: "starting", meetingId, reason: "start" }),
      eventOf("session.state", { state: "live", meetingId, reason: "start" }),
      eventOf("meetings.changed", { meetingId })
    ])
  })

  test("tells the connection that asked of the session before it answers it", async () => {
    const { socketPath } = await serving()
    const peer = await listeningPeer(socketPath, ["session.state"])

    peer.sendJson({ jsonrpc: "2.0", id: 1, method: "session.start", params: { source: "transcript" } })

    expect(await next(peer, 3)).toMatchObject([
      { method: "session.state", params: { state: "starting" } },
      { method: "session.state", params: { state: "live" } },
      { id: 1, result: { meetingId: expect.any(String) } }
    ])
  })

  test("starts a meeting that is not kept, and one with no title, when asked to", async () => {
    const { db, peer } = await serving()

    const meetingId = await start(peer, { source: "transcript", keep: false })

    expect(readMeeting(db, meetingId)).toMatchObject({ title: null, keep: false, status: "live" })
  })

  test("is refused with conflict while a session runs, whoever asks, and leaves that session as it is", async () => {
    const { socketPath, db, peer } = await serving()
    const other = await greetedPeer(socketPath)
    const meetingId = await start(peer)

    const refusals = [
      await peer.request(2, "session.start", { source: "transcript" }),
      await other.request(2, "session.start", { source: "transcript" })
    ]

    const refusal = errorOf(2, "conflict", "the session is live, so it cannot take start")
    expect(refusals).toEqual([refusal, refusal])
    expect(db.all("SELECT id, status FROM meeting")).toEqual([{ id: meetingId, status: "live" }])
  })

  test("of a session that takes audio is refused with not_configured while no key is set, naming the keys and storing no meeting", async () => {
    const { db, peer, listener } = await serving()

    const refusal = await peer.request(1, "session.start", { source: "audio" })

    expect(refusal).toEqual(
      errorOf(1, "not_configured", "no key is set for speech-to-text: set assemblyai.apiKey or deepgram.apiKey", {
        details: { secrets: ["assemblyai.apiKey", "deepgram.apiKey"] }
      })
    )
    expect(db.all("SELECT id FROM meeting")).toEqual([])
    // Had the session told of anything, it would have arrived here before this answer.
    expect(await listener.request(2, "session.get", {})).toEqual(successOf(2, IDLE))
  })

  test("of a session that takes a client's own words needs no key", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "session.start", { source: "transcript" })).toMatchObject({ result: { meetingId: expect.any(String) } })
  })

  test("carries an interrupted meeting on when it is named, and answers not_found for a meeting that does not exist", async () => {
    const { socketPath, db, sessionService, peer } = await serving()
    const meetingId = await start(peer, { title: TITLE, source: "transcript" })
    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    sessionService.interrupt()
    const other = await greetedPeer(socketPath)

    const unknown = await other.request(2, "session.start", { source: "transcript", continues: "meeting-9" })
    const carriedOn = await other.request(3, "session.start", { source: "transcript", continues: meetingId })
    await other.request(4, "session.transcriptEvent", line(ANSWER, 1_000, 3_000, "microphone"))
    await other.request(5, "session.finish", {})

    expect(unknown).toEqual(errorOf(2, "not_found", "no meeting has the id the session was to continue"))
    expect(carriedOn).toEqual(successOf(3, { meetingId }))
    expect(meetingLines(db, meetingId).map(({ seq, startMs, endMs, text }) => ({ seq, startMs, endMs, text }))).toEqual([
      { seq: 1, startMs: 5_000, endMs: 9_400, text: QUESTION },
      { seq: 2, startMs: 10_400, endMs: 12_400, text: ANSWER }
    ])
    expect(readMeeting(db, meetingId)).toMatchObject({ title: TITLE, status: "finished" })
  })

  test("tells the calendar of the meeting it started, with the event whose cue was clicked, and of no start it refused", async () => {
    const heard: [meetingId: string, event: unknown][] = []
    const { peer } = await serving({ calendar: { started: (meetingId, event) => void heard.push([meetingId, event]) } })
    const event = { accountId: "acct-made-up-calendar", eventId: "evt-made-up-heron-review" }

    const clicked = await start(peer, { source: "transcript", event })
    const whileLive = await peer.request(2, "session.start", { source: "transcript" })
    await peer.request(3, "session.finish", {})
    const unknown = await peer.request(4, "session.start", { source: "transcript", continues: "meeting-9" })
    const unclicked = await start(peer)

    expect(whileLive).toMatchObject({ error: { data: { code: "conflict" } } })
    expect(unknown).toMatchObject({ error: { data: { code: "not_found" } } })
    expect(heard).toEqual([
      [clicked, event],
      [unclicked, undefined]
    ])
  })
})

describe("session.get", () => {
  test("answers that the session is idle, in no meeting, before one has started and after it has ended", async () => {
    const { peer } = await serving()

    const before = await peer.request(1, "session.get", {})
    await start(peer)
    await peer.request(2, "session.finish", {})

    expect(before).toEqual(successOf(1, IDLE))
    expect(await peer.request(3, "session.get", {})).toEqual(successOf(3, IDLE))
  })

  test("answers with the state and the meeting of the session that runs, to any connection", async () => {
    const { socketPath, peer } = await serving()
    const other = await greetedPeer(socketPath)
    const meetingId = await start(peer)

    const live = await other.request(1, "session.get", {})
    await other.request(2, "session.pause", {})

    expect(live).toEqual(successOf(1, { state: "live", meetingId }))
    expect(await other.request(3, "session.get", {})).toEqual(successOf(3, { state: "paused", meetingId }))
  })
})

describe("session.pause and session.resume", () => {
  test("answer with nothing, mark the meeting as it then stands, and tell of each change and of the changed meeting", async () => {
    const { db, peer, listener } = await serving()
    const meetingId = await start(peer)
    await next(listener, 3)

    const paused = await peer.request(1, "session.pause", {})
    const whilePaused = readMeeting(db, meetingId)?.status
    const resumed = await peer.request(2, "session.resume", {})

    expect([paused, resumed]).toEqual([successOf(1, {}), successOf(2, {})])
    expect([whilePaused, readMeeting(db, meetingId)?.status]).toEqual(["paused", "live"])
    expect(await next(listener, 4)).toEqual([
      eventOf("session.state", { state: "paused", meetingId, reason: "pause" }),
      eventOf("meetings.changed", { meetingId }),
      eventOf("session.state", { state: "live", meetingId, reason: "resume" }),
      eventOf("meetings.changed", { meetingId })
    ])
  })

  test("are refused with conflict while no session runs", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "session.pause", {})).toEqual(errorOf(1, "conflict", "the session is idle, so it cannot take pause"))
    expect(await peer.request(2, "session.resume", {})).toEqual(errorOf(2, "conflict", "the session is idle, so it cannot take resume"))
  })
})

describe("session.transcriptEvent", () => {
  test("stores a finished line and tells of it with its number before the call is answered", async () => {
    const { socketPath, db } = await serving()
    const peer = await listeningPeer(socketPath, ["session.transcript"])
    const meetingId = await start(peer)

    peer.sendJson({ jsonrpc: "2.0", id: 1, method: "session.transcriptEvent", params: line(QUESTION, 5_000, 9_400) })

    expect(await next(peer, 2)).toEqual([
      eventOf("session.transcript", {
        meetingId,
        seq: 1,
        channel: "system",
        text: QUESTION,
        final: true,
        startMs: 5_000,
        endMs: 9_400,
        echo: false
      }),
      successOf(1, {})
    ])
    expect(meetingLines(db, meetingId)).toMatchObject([{ seq: 1, channel: "system", text: QUESTION, echo: false }])
  })

  test("tells of words in progress without a number, and stores none of them", async () => {
    const { db, peer, listener } = await serving()
    const meetingId = await start(peer)
    await next(listener, 3)

    await peer.request(1, "session.transcriptEvent", {
      kind: "partial",
      channel: "system",
      text: "Who is on",
      startMs: 5_000,
      endMs: 6_000
    })

    expect(await listener.nextJson()).toEqual(
      eventOf("session.transcript", {
        meetingId,
        seq: null,
        channel: "system",
        text: "Who is on",
        final: false,
        startMs: 5_000,
        endMs: 6_000,
        echo: false
      })
    )
    expect(meetingLines(db, meetingId)).toEqual([])
  })

  test("takes the end of a turn, which is answered and stores nothing", async () => {
    const { db, peer } = await serving()
    const meetingId = await start(peer)

    const answer = await peer.request(1, "session.transcriptEvent", {
      kind: "turnEnd",
      channel: "system",
      text: "",
      startMs: 9_400,
      endMs: 9_400
    })

    expect(answer).toEqual(successOf(1, {}))
    expect(meetingLines(db, meetingId)).toEqual([])
  })

  test("holds a line of the microphone for the echo filter, and marks the one that repeats the other side", async () => {
    const { db, clock, peer, listener } = await serving()
    const meetingId = await start(peer)
    await next(listener, 3)

    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await peer.request(2, "session.transcriptEvent", line("who is on call for the heron census", 5_100, 9_500, "microphone"))
    const held = meetingLines(db, meetingId).length
    clock.advance(ECHO_HOLD_MS)

    expect(held).toBe(1)
    expect(await next(listener, 2)).toMatchObject([
      { params: { seq: 1, channel: "system", echo: false } },
      { params: { seq: 2, channel: "microphone", echo: true, final: true } }
    ])
    expect(meetingLines(db, meetingId).map(({ seq, echo }) => [seq, echo])).toEqual([
      [1, false],
      [2, true]
    ])
  })

  test("is refused with conflict from a connection that did not start the session, while no session runs, and by a session that takes audio", async () => {
    const { socketPath, peer } = await serving({ secrets: STT_KEYS, provider: new ScriptedStt() })
    const other = await greetedPeer(socketPath)
    const said = line(QUESTION, 5_000, 9_400)

    const idle = await peer.request(1, "session.transcriptEvent", said)
    await start(peer)
    const foreign = await other.request(2, "session.transcriptEvent", said)
    await peer.request(3, "session.discard", {})
    await start(peer, { source: "audio" })

    expect(idle).toEqual(errorOf(1, "conflict", "the session is idle, so it cannot take transcriptEvent"))
    expect(foreign).toEqual(errorOf(2, "conflict", "only the connection that started the session may send it transcript events"))
    expect(await peer.request(4, "session.transcriptEvent", said)).toEqual(
      errorOf(4, "conflict", "the session takes audio, so it cannot take transcript events")
    )
  })
})

describe("a line of a meeting that is kept", () => {
  test("goes into the event log under the account of the user's meetings, and the background work is told", async () => {
    const { bench, db, counts, peer } = await serving()
    const meetingId = await start(peer, { title: TITLE, source: "transcript" })

    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))

    expect(readAccount(db, MEETINGS_ACCOUNT)).toMatchObject({ source: "meeting", status: "connected" })
    expect(storedEvents(bench.db)).toMatchObject([
      {
        objectId: `transcript_segment:${meetingId}/1`,
        op: "upsert",
        payload: { meetingId, meetingTitle: TITLE, seq: 1, channel: "system", startMs: 5_000, endMs: 9_400, text: QUESTION }
      }
    ])
    expect(counts.wakes).toBe(1)
  })

  test("stays out of the log when it is an echo: the other side's words are in it already", async () => {
    const { bench, clock, peer } = await serving()
    await start(peer)

    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await peer.request(2, "session.transcriptEvent", line("who is on call for the heron census", 5_100, 9_500, "microphone"))
    clock.advance(ECHO_HOLD_MS)

    expect(storedEvents(bench.db).map((event) => event.payload)).toMatchObject([{ channel: "system" }])
  })
})

describe("a meeting that is not kept", () => {
  test("has its lines told of and held while it runs, and leaves nothing behind when it is finished: no row, no event, no account", async () => {
    const { bench, db, counts, peer, listener } = await serving()
    const meetingId = await start(peer, { source: "transcript", keep: false })
    await next(listener, 3)

    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    const whileItRan = meetingLines(db, meetingId).map((stored) => stored.text)
    const finished = await peer.request(2, "session.finish", {})

    expect(whileItRan).toEqual([QUESTION])
    expect(await listener.nextJson()).toMatchObject({ method: "session.transcript", params: { seq: 1, text: QUESTION, final: true } })
    expect(finished).toEqual(successOf(2, { meetingId, lines: 1 }))
    expect(db.all("SELECT id FROM meeting")).toEqual([])
    expect(db.all("SELECT seq FROM meeting_segment")).toEqual([])
    expect(storedEvents(bench.db)).toEqual([])
    expect(readAccount(db, MEETINGS_ACCOUNT)).toBeUndefined()
    // The background work was told of one thing to do: to empty the database's log file, which still holds the deleted rows.
    expect(counts.wakes).toBe(1)
    expect(db.all("SELECT kind FROM job")).toEqual([{ kind: TRUNCATE_LOG_JOB }])
  })
})

describe("session.finish", () => {
  test("answers with the meeting and how many lines it holds, having stored its end, and tells of the session finishing and then idle", async () => {
    const { db, clock, peer, listener } = await serving()
    const meetingId = await start(peer)
    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await peer.request(2, "session.transcriptEvent", line(ANSWER, 10_000, 12_000, "microphone"))
    await next(listener, 4)
    clock.advance(30_000)

    const finished = await peer.request(3, "session.finish", {})

    expect(finished).toEqual(successOf(3, { meetingId, lines: 2 }))
    expect(readMeeting(db, meetingId)).toMatchObject({ status: "finished", endedAt: at(0, 30), lines: 2 })
    expect(await next(listener, 4)).toEqual([
      eventOf("session.transcript", {
        meetingId,
        seq: 2,
        channel: "microphone",
        text: ANSWER,
        final: true,
        startMs: 10_000,
        endMs: 12_000,
        echo: false
      }),
      eventOf("session.state", { state: "finishing", meetingId, reason: "finish" }),
      eventOf("session.state", { state: "idle", meetingId, reason: "finish" }),
      eventOf("meetings.changed", { meetingId })
    ])
  })

  test("is refused with conflict while no session runs", async () => {
    const { peer } = await serving()

    expect(await peer.request(1, "session.finish", {})).toEqual(errorOf(1, "conflict", "the session is idle, so it cannot take finish"))
  })
})

describe("session.discard", () => {
  test("erases the meeting with its lines, removes them from the event log in the same step, and tells of the session going idle", async () => {
    const { bench, db, peer, listener } = await serving()
    const meetingId = await start(peer)
    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await next(listener, 4)

    const discarded = await peer.request(2, "session.discard", {})

    expect(discarded).toEqual(successOf(2, {}))
    expect(db.all("SELECT id FROM meeting")).toEqual([])
    expect(storedEvents(bench.db)).toMatchObject([
      { objectId: `transcript_segment:${meetingId}/1`, op: "upsert", payload: null },
      { objectId: `transcript_segment:${meetingId}/1`, op: "tombstone", payload: null }
    ])
    expect(await next(listener, 2)).toEqual([
      eventOf("session.state", { state: "idle", meetingId, reason: "discard" }),
      eventOf("meetings.changed", { meetingId })
    ])
    expect(await peer.request(3, "session.get", {})).toEqual(successOf(3, IDLE))
  })

  test("tells whoever asked to hear of it which subjects' facts changed with the lines of the kept meeting it erased, once", async () => {
    const { db, socketPath, peer } = await serving()
    const meetingId = await start(peer)
    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    // Who owns ENG-101, as a reading of the line would have said it.
    const owner: FactKey = {
      subjectId: ensureEntity(
        db,
        { accountId: ACCOUNT, source: "linear", objectId: "issue:ENG-101", type: "issue", label: "ENG-101" },
        at(0)
      ),
      predicate: "owner"
    }
    const segment = { accountId: MEETINGS_ACCOUNT, source: "meeting", objectId: `transcript_segment:${meetingId}/1` }
    insertClaim(db, said({ key: owner, tier: 3, value: "identity-okapi", at: at(0), object: segment }))
    recomputeKey(db, owner, at(0))
    const facts = await listeningPeer(socketPath, ["facts.changed"])

    await peer.request(2, "session.discard", {})

    expect(await facts.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [owner.subjectId] }))
    // Had it been told twice, the second would have arrived here before this answer.
    expect(await facts.request(3, "session.get", {})).toEqual(successOf(3, IDLE))
  })

  test("keeps the meeting and its lines when the log cannot take their removal: both go together or not at all", async () => {
    const { bench, db, peer } = await serving()
    const meetingId = await start(peer)
    await peer.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    db.exec(
      "CREATE TRIGGER refuse_removal BEFORE INSERT ON source_event WHEN NEW.op = 'tombstone' BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )

    const refusal = await peer.request(2, "session.discard", {})

    expect(refusal).toEqual(errorOf(2, "internal", "session.discard failed inside the core"))
    expect(meetingLines(db, meetingId).map((stored) => stored.text)).toEqual([QUESTION])
    expect(storedEvents(bench.db)).toMatchObject([{ op: "upsert", payload: { text: QUESTION } }])
    expect(await peer.request(3, "session.get", {})).toEqual(successOf(3, { state: "live", meetingId }))
  })
})

describe("the connection that started a session", () => {
  test("leaves a meeting that is kept interrupted when it closes, which the others hear of, and a later session can carry on in", async () => {
    const { socketPath, db, peer, listener } = await serving()
    const owner = await greetedPeer(socketPath)
    const meetingId = await start(owner)
    await owner.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await next(listener, 4)

    owner.close()

    expect(await next(listener, 2)).toEqual([
      eventOf("session.state", { state: "idle", meetingId, reason: "stop" }),
      eventOf("meetings.changed", { meetingId })
    ])
    expect(readMeeting(db, meetingId)).toMatchObject({ status: "interrupted", endedAt: null, lines: 1 })
    expect(await peer.request(2, "session.start", { source: "transcript", continues: meetingId })).toEqual(successOf(2, { meetingId }))
  })

  test("closes the streams of a session that takes audio when it closes, so that none is billed for a meeting nobody feeds", async () => {
    const provider = new ScriptedStt()
    const { socketPath, listener } = await serving({ secrets: STT_KEYS, provider })
    const owner = await greetedPeer(socketPath)
    await start(owner, { source: "audio" })
    owner.send(encodeAudioFrame({ channel: 1, firstSample: 0, samples: new Int16Array(FRAME_SAMPLES) }))
    await owner.request(1, "session.get", {})
    const whileOpen = provider.streams.map((stream) => stream.state)

    owner.close()
    await next(listener, 5)

    expect(whileOpen).toEqual(["open"])
    expect(provider.streams.map((stream) => stream.state)).toEqual(["aborted"])
  })

  test("takes a meeting that was not to be kept with it when it closes", async () => {
    const { socketPath, db, listener } = await serving()
    const owner = await greetedPeer(socketPath)
    await start(owner, { source: "transcript", keep: false })
    await owner.request(1, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await next(listener, 4)

    owner.close()
    await next(listener, 2)

    expect(db.all("SELECT id FROM meeting")).toEqual([])
  })

  test("that closes after its session has ended leaves the session another connection has started alone", async () => {
    const { socketPath, rpc, db, peer } = await serving()
    const first = await greetedPeer(socketPath)
    await start(first)
    await first.request(1, "session.finish", {})
    const meetingId = await start(peer)

    first.close()
    // The server hears of the close on a later turn than this side does: two connections are left once it has.
    while (rpc.connectionCount() > 2) await eventLoopTurn()

    expect(await peer.request(2, "session.get", {})).toEqual(successOf(2, { state: "live", meetingId }))
    expect(readMeeting(db, meetingId)).toMatchObject({ status: "live" })
  })
})

describe("audio frames", () => {
  /** A frame of 20 ms whose samples all hold the frame's number, so that a test can tell which frames a stream was sent. */
  function frame(channel: 0 | 1, number: number): Uint8Array {
    return encodeAudioFrame({ channel, firstSample: number * FRAME_SAMPLES, samples: new Int16Array(FRAME_SAMPLES).fill(number + 1) })
  }

  test("reach the session from the connection that started it, each channel on a stream of its own, and from no other connection", async () => {
    const provider = new ScriptedStt()
    const { socketPath, peer } = await serving({ secrets: STT_KEYS, provider })
    const other = await greetedPeer(socketPath)
    await start(peer, { source: "audio" })

    for (const number of [0, 1, 2]) {
      peer.send(frame(1, number))
      peer.send(frame(0, number))
    }
    other.send(frame(1, 3))
    // A connection is served in order, so by these answers the frames before them have been taken.
    await peer.request(1, "session.get", {})
    await other.request(1, "session.get", {})

    const heard = provider.streams.map((stream) => [...new Set(stream.samples)])
    expect(heard).toEqual([
      [1, 2, 3],
      [1, 2, 3]
    ])
    expect(provider.streams.map((stream) => stream.samples.length)).toEqual([3 * FRAME_SAMPLES, 3 * FRAME_SAMPLES])
  })

  test("have what the provider heard in them told of as lines, and a stream that fails told of as a notice", async () => {
    const question = { fromSample: 0, toSample: 2 * FRAME_SAMPLES, text: QUESTION, turnEnd: true }
    const provider = new ScriptedStt({ scripts: [[question]] })
    const { peer, listener } = await serving({ secrets: STT_KEYS, provider })
    const meetingId = await start(peer, { source: "audio" })
    await next(listener, 3)

    for (const number of [0, 1]) peer.send(frame(1, number))
    await peer.request(1, "session.get", {})
    const lines = await next(listener, 2)
    provider.last().fail("unavailable", 1011)

    expect(lines).toMatchObject([
      { method: "session.transcript", params: { meetingId, seq: null, channel: "system", final: false } },
      { method: "session.transcript", params: { meetingId, seq: 1, channel: "system", text: QUESTION, final: true, startMs: 0, endMs: 40 } }
    ])
    expect(await listener.nextJson()).toEqual(eventOf("session.notice", { code: "stt_reconnecting", channel: "system" }))
  })

  test("that reach a provider which cannot open a stream fail no frame: the clients are told, and the session is paused when trying again has not helped", async () => {
    const provider: SttProvider = {
      name: "deepgram",
      open() {
        throw new TypeError("no stream for the heron census")
      }
    }
    const { peer, listener, clock, logs } = await serving({ secrets: STT_KEYS, provider })
    const meetingId = await start(peer, { source: "audio" })
    await next(listener, 3)

    for (const number of [0, 1, 2]) peer.send(frame(1, number))
    await peer.request(1, "session.get", {})
    for (let failure = 1; failure < MAX_STREAM_FAILURES; failure++) clock.advance(reconnectDelayMs(failure))

    // Asked first: a session left live and deaf is then seen here, and not waited on for notices that never come.
    expect(await peer.request(2, "session.get", {})).toEqual(successOf(2, { state: "paused", meetingId }))
    const failed = logs.flatMap((log) => log.records).filter((record) => record.event === "frame_failed" || record.event === "event_failed")
    expect(failed).toEqual([])
    const reconnecting = eventOf("session.notice", { code: "stt_reconnecting", channel: "system" })
    expect(await next(listener, 7)).toEqual([
      reconnecting,
      reconnecting,
      reconnecting,
      reconnecting,
      eventOf("session.notice", { code: "stt_failed", channel: "system" }),
      eventOf("session.state", { state: "paused", meetingId, reason: "stt_failed" }),
      eventOf("meetings.changed", { meetingId })
    ])
    for (const log of logs) log.assertNoContent(["heron", "no stream for"])
  })
})

// The provider's own client on scripted sockets, under the session: what a stream that says nothing comes to for a client.
describe("a provider that takes the audio and says nothing", () => {
  test("is not sent a meeting for nothing: its streams fail one after another, the clients are told, and the session is paused", async () => {
    const { bench, sessionService, sockets, published } = liveParts({ secrets: STT_KEYS })
    const { session } = sessionService
    const { meetingId } = session.start({ connectionId: "connection-1", keep: true, source: "audio" })

    // Forty seconds of the other side's audio, as it is spoken. Every connection that is asked for is taken, and then left silent.
    for (let number = 0; number < 2_000; number++) {
      session.audio("connection-1", { channel: 1, firstSample: number * FRAME_SAMPLES, samples: new Int16Array(FRAME_SAMPLES) })
      for (const socket of sockets.sockets) if (socket.state === "connecting") socket.open()
      bench.clock.advance(20)
      // A stream tells of its end only once the call that sent it audio has returned.
      await Promise.resolve()
    }

    const reconnecting = { code: "stt_reconnecting", channel: "system" }
    expect(published.filter(({ event }) => event === "session.notice").map(({ params }) => params)).toEqual([
      reconnecting,
      reconnecting,
      reconnecting,
      reconnecting,
      { code: "stt_failed", channel: "system" }
    ])
    expect(sessionService.standing()).toEqual({ state: "paused", meetingId })
    expect(sockets.sockets.map((socket) => socket.state)).toEqual(["closed", "closed", "closed", "closed", "closed"])
    expect(bench.logger.records.filter((record) => record.event === "stream_failed").map((record) => record.fields.failure)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable",
      "unavailable"
    ])
    expect(bench.logger.records.filter((record) => record.event === "stream_closed")).toHaveLength(5)
  })
})

// The provider's own client on scripted sockets, under the session: what audio that could not wait comes to for a client.
describe("a provider whose connection is long in coming up", () => {
  test("is sent the newest five seconds of what was said meanwhile, and the gap that leaves is told of, logged and counted", async () => {
    const { bench, sessionService, sockets, published } = liveParts({ secrets: { "deepgram.apiKey": STT_KEYS["deepgram.apiKey"] } })
    const { session } = sessionService
    const { meetingId } = session.start({ connectionId: "connection-1", keep: true, source: "audio" })
    const noticed = (): unknown[] => published.filter(({ event }) => event === "session.notice").map(({ params }) => params)

    // Eight seconds of the other side's audio, each frame filled with its own number, before the connection is up.
    for (let number = 0; number < 400; number++) {
      const samples = new Int16Array(FRAME_SAMPLES).fill(number)
      session.audio("connection-1", { channel: 1, firstSample: number * FRAME_SAMPLES, samples })
    }
    const whileItWaited = noticed()
    sockets.last().open()
    const finishing = session.finish()
    bench.clock.advance(5_000)
    await finishing

    const sent = audioOf(sockets.last()).flat()
    expect(whileItWaited).toEqual([])
    // The first three seconds were let go of: what the provider got begins with frame 150.
    expect([sent.length, sent[0], sent.at(-1)]).toEqual([250 * FRAME_SAMPLES, 150, 399])
    expect(noticed()).toEqual([{ code: "audio_gap", channel: "system" }])
    expect(bench.logger.records.filter((record) => record.event === "audio_dropped").map((record) => record.fields)).toEqual([
      { meetingId, channel: "system", samples: 150 * FRAME_SAMPLES, reopened: false }
    ])
    expect(bench.logger.records.filter((record) => record.event === "ended").map((record) => record.fields.gaps)).toEqual([1])
    expect(bench.logger.records.filter((record) => record.event === "stream_closed").map((record) => record.fields.droppedSamples)).toEqual(
      [150 * FRAME_SAMPLES]
    )
  })
})

// The provider's own client on scripted sockets, under the session: what a connection that never comes up is counted for.
describe("a provider whose connection never comes up", () => {
  // Deepgram's price is applied to the audio a stream was handed, and AssemblyAI's to the time it was waited for.
  test.each([
    ["deepgram", 0.0004, 0.0008],
    ["assemblyai", 0.0025 / 6, 0.0025 / 6]
  ] as const)(
    "is sent nothing, and at %s each stream is counted and priced all the same: five seconds open, and the audio it was handed meanwhile, ten seconds of it for the one opened in place of the first",
    (name, firstCost, secondCost) => {
      const key = `${name}.apiKey` as const
      const { bench, sessionService, sockets } = liveParts({ secrets: { [key]: STT_KEYS[key] } })
      const { session } = sessionService
      session.start({ connectionId: "connection-1", keep: true, source: "audio" })
      let heard = 0
      // So much more of the other side's audio, as it is spoken.
      const hear = (ms: number): void => {
        for (const until = heard + ms / 20; heard < until; heard++) {
          session.audio("connection-1", { channel: 1, firstSample: heard * FRAME_SAMPLES, samples: new Int16Array(FRAME_SAMPLES) })
          bench.clock.advance(20)
        }
      }
      // A scripted socket waits for ever. The real one gives up a handshake that has gone unanswered this long, in this way.
      const giveUp = (): void => sockets.last().fail(new HandshakeTimeoutError(HANDSHAKE_TIMEOUT_MS))

      hear(HANDSHAKE_TIMEOUT_MS)
      giveUp()
      // The stream opened in its place is handed the channel's last five seconds, then what is said while it is waited for.
      hear(reconnectDelayMs(1))
      hear(HANDSHAKE_TIMEOUT_MS)
      giveUp()

      expect(sockets.sockets.map((socket) => socket.sent)).toEqual([[], []])
      expect(bench.db.all("SELECT open_ms, audio_ms, cost_usd, closed FROM stt_usage ORDER BY rowid")).toEqual([
        { open_ms: 5_000, audio_ms: 5_000, cost_usd: expect.closeTo(firstCost, 12), closed: 1 },
        { open_ms: 5_000, audio_ms: 10_000, cost_usd: expect.closeTo(secondCost, 12), closed: 1 }
      ])
    }
  )
})

describe("interrupting the session", () => {
  test("logs what could not be stored by its name and throws nothing, having ended the session all the same", async () => {
    const { bench, db, sessionService, peer } = await serving()
    const meetingId = await start(peer)
    db.exec("CREATE TRIGGER refuse_status BEFORE UPDATE ON meeting BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    sessionService.interrupt()

    expect(bench.logger.records.filter((record) => record.event === "stop_failed")).toEqual([
      { level: "error", scope: "live", event: "stop_failed", fields: { error: "Error", code: "ERR_SQLITE_ERROR" } }
    ])
    expect(sessionService.standing()).toEqual(IDLE)
    expect(readMeeting(db, meetingId)).toMatchObject({ status: "live" })
  })

  test("does nothing while no session runs", async () => {
    const { bench, sessionService, published } = await serving()

    sessionService.interrupt()

    expect(published).toEqual([])
    expect(bench.logger.records).toEqual([])
  })
})

describe("the log of the session's methods", () => {
  test("holds the meeting's id, counts and states, and none of the words said nor the title", async () => {
    const { clock, logs, peer } = await serving()
    await start(peer, { title: TITLE, source: "transcript" })
    await peer.request(1, "session.transcriptEvent", {
      kind: "partial",
      channel: "system",
      text: "Who is on call",
      startMs: 5_000,
      endMs: 6_500
    })
    await peer.request(2, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await peer.request(3, "session.transcriptEvent", line(ANSWER, 10_000, 12_000, "microphone"))
    clock.advance(ECHO_HOLD_MS)
    await peer.request(4, "session.pause", {})
    await peer.request(5, "session.resume", {})
    await peer.request(6, "session.finish", {})
    await start(peer, { title: TITLE, source: "transcript", keep: false })
    await peer.request(7, "session.transcriptEvent", line(QUESTION, 5_000, 9_400))
    await peer.request(8, "session.discard", {})

    for (const log of logs) log.assertNoContent([QUESTION, ANSWER, TITLE, "heron", "okapi", "census", "Friday", "Who is on call"])
    expect(logs.flatMap((log) => log.records).filter((record) => record.level === "warn" || record.level === "error")).toEqual([])
  })
})
