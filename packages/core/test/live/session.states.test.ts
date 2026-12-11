import { RpcError } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { decide, LIVE_INPUTS, LIVE_STATES, type LiveInput, type LiveState } from "../../src/live/session"
import { insertMeeting, listMeetings, readMeeting, setMeetingStatus } from "../../src/store/index"
import {
  CONNECTION,
  hear,
  isRpcError,
  logged,
  notices,
  openBench,
  OTHER_CONNECTION,
  request,
  say,
  sentMs,
  sessionOn,
  START,
  started,
  stateOf,
  states,
  statusOf,
  stored,
  thrownBy,
  TITLE,
  type Bench
} from "./support"

type ClientInput = Exclude<LiveInput, "streamWords" | "streamFailed" | "keyChanged">

const CLIENT_INPUTS: readonly ClientInput[] = ["start", "pause", "resume", "finish", "discard", "audio", "transcriptEvent", "stop"]

/** What each input does in each state, a row to a state and a column to an input, in the order of LIVE_INPUTS. */
const DECISIONS: Record<LiveState, string> = {
  idle: "     begin  refuse refuse refuse refuse  drop refuse ignore    drop ignore ignore",
  starting: " refuse refuse refuse refuse refuse  drop refuse interrupt drop ignore ignore",
  live: "     refuse pause  ignore finish discard send take   interrupt take retry  pause",
  paused: "   refuse ignore resume finish discard drop refuse interrupt take ignore ignore",
  finishing: "refuse refuse refuse join   discard drop refuse interrupt take ignore ignore"
}

/**
 * What a client sees of each input in each state, as "refusal, state right after, state once settled, the meeting in the
 * database once settled". An input in `starting` is one made by whoever is told that the session is starting.
 */
const WALK: Record<LiveState, Record<ClientInput, string>> = {
  idle: {
    start: "- live live live",
    pause: "conflict idle idle none",
    resume: "conflict idle idle none",
    finish: "conflict idle idle none",
    discard: "conflict idle idle none",
    audio: "- idle idle none",
    transcriptEvent: "conflict idle idle none",
    stop: "- idle idle none"
  },
  starting: {
    start: "conflict starting live live",
    pause: "conflict starting live live",
    resume: "conflict starting live live",
    finish: "conflict starting live live",
    discard: "conflict starting live live",
    audio: "- starting live live",
    transcriptEvent: "conflict starting live live",
    stop: "- idle idle none"
  },
  live: {
    start: "conflict live live live",
    pause: "- paused paused paused",
    resume: "- live live live",
    finish: "- finishing idle finished",
    discard: "- idle idle none",
    audio: "- live live live",
    transcriptEvent: "- live live live",
    stop: "- idle idle interrupted"
  },
  paused: {
    start: "conflict paused paused paused",
    pause: "- paused paused paused",
    resume: "- live live live",
    finish: "- finishing idle finished",
    discard: "- idle idle none",
    audio: "- paused paused paused",
    transcriptEvent: "conflict paused paused paused",
    stop: "- idle idle interrupted"
  },
  finishing: {
    start: "conflict finishing idle finished",
    pause: "conflict finishing idle finished",
    resume: "conflict finishing idle finished",
    finish: "- finishing idle finished",
    discard: "- idle idle none",
    audio: "- finishing idle finished",
    transcriptEvent: "conflict finishing idle finished",
    stop: "- idle idle interrupted"
  }
}

/** Makes an input as a client would, and resolves with the error it was answered with, or undefined. */
function apply(bench: Bench, input: ClientInput): Promise<unknown> {
  const { session } = bench
  if (input === "finish")
    return session.finish().then(
      () => undefined,
      (err: unknown) => err
    )
  const calls: Record<Exclude<ClientInput, "finish">, () => unknown> = {
    start: () => session.start(request({ connectionId: OTHER_CONNECTION })),
    pause: () => session.pause(),
    resume: () => session.resume(),
    discard: () => session.discard(),
    audio: () => hear(bench, "system", 200, 300),
    transcriptEvent: () => say(bench, { type: "final", channel: "system", text: "The heron budget is approved.", startMs: 0, endMs: 900 }),
    stop: () => session.stop()
  }
  return Promise.resolve(thrownBy(calls[input]))
}

interface Walked {
  /** What a client sees, in the form of the table above. */
  seen: string
  refused: boolean
  /** How much audio the input got to a stream, in milliseconds. */
  audioTaken: number
  /** How many transcript lines were told of. */
  linesTold: number
}

/** Brings a new session to a state and makes the input there. */
async function walk(state: LiveState, input: ClientInput): Promise<Walked> {
  const bench = openBench()
  // A session takes either audio or transcript events, so each input meets the kind of session that can take it.
  const source = input === "transcriptEvent" ? "transcript" : "audio"
  const audioSent = (): number => bench.provider.streams.reduce((ms, stream) => ms + sentMs(stream), 0)
  let answered: Promise<unknown> = Promise.resolve()
  let after: LiveState = "idle"
  let audioTaken = 0
  const act = (): void => {
    const before = audioSent()
    answered = apply(bench, input)
    after = stateOf(bench)
    audioTaken = audioSent() - before
  }
  if (state === "starting") {
    bench.onEmit = (event) => {
      if (event.type !== "state" || event.state !== "starting") return
      bench.onEmit = () => {}
      act()
    }
    thrownBy(() => bench.session.start(request({ source })))
  } else {
    if (state !== "idle") bench.session.start(request({ source }))
    if (state !== "idle" && source === "audio") hear(bench, "system", 0, 100)
    if (state === "paused") bench.session.pause()
    // The finish in flight is cut short by some inputs, and then answers with an error of its own.
    if (state === "finishing") void bench.session.finish().catch(() => {})
    act()
  }
  const refusal = await answered
  await bench.clock.turn()
  const meeting = listMeetings(bench.db)[0]
  return {
    seen: [refusal instanceof RpcError ? refusal.code : "-", after, stateOf(bench), meeting?.status ?? "none"].join(" "),
    refused: refusal !== undefined,
    audioTaken,
    linesTold: bench.events.filter((event) => event.type === "transcript").length
  }
}

describe("decide", () => {
  test.each(LIVE_STATES)("says what every input does while the session is %s", (state) => {
    const decisions = DECISIONS[state].trim().split(/\s+/)

    expect(LIVE_INPUTS.map((input) => decide(state, input))).toEqual(decisions)
    expect(decisions).toHaveLength(LIVE_INPUTS.length)
  })
})

describe("every input a client can make, in every state", () => {
  const pairs = LIVE_STATES.flatMap((state) => CLIENT_INPUTS.map((input) => [state, input] as const))

  test.each(pairs)("while %s, %s", async (state, input) => {
    expect((await walk(state, input)).seen).toBe(WALK[state][input])
  })

  test.each(pairs)("while %s, %s does what the rule book decides: refused, taken or left", async (state, input) => {
    const decision = decide(state, input)

    const { refused, audioTaken, linesTold } = await walk(state, input)

    expect(refused).toBe(decision === "refuse")
    expect(audioTaken).toBe(decision === "send" ? 100 : 0)
    expect(linesTold).toBe(decision === "take" ? 1 : 0)
  })
})

describe("start", () => {
  test("stores the meeting as live before it returns, and tells of a session that is starting and then live", () => {
    const bench = openBench()

    const { meetingId } = bench.session.start(request())

    expect(readMeeting(bench.db, meetingId)).toEqual({
      id: meetingId,
      title: TITLE,
      startedAt: new Date(START).toISOString(),
      endedAt: null,
      status: "live",
      keep: true,
      lines: 0
    })
    expect(bench.events).toEqual([
      { type: "state", state: "starting", meetingId, reason: "start" },
      { type: "state", state: "live", meetingId, reason: "start" }
    ])
    expect(logged(bench, "started")).toMatchObject([{ fields: { meetingId, source: "audio", keep: true, continued: false } }])
  })

  test("stores a meeting without a title, and one that is not to be kept, as such", () => {
    const bench = openBench()

    const { meetingId } = bench.session.start({ connectionId: CONNECTION, keep: false, source: "transcript" })

    expect(readMeeting(bench.db, meetingId)).toMatchObject({ title: null, keep: false, status: "live" })
  })

  test("runs one session at a time: a second start is refused, whoever asks, and the first goes on", () => {
    const bench = started()
    hear(bench, "system", 0, 100)

    const refusals = [OTHER_CONNECTION, CONNECTION].map((connectionId) => thrownBy(() => bench.session.start(request({ connectionId }))))
    bench.provider.stream(0).final("The heron budget is approved.", 0, 80)

    expect(refusals.map((err) => isRpcError(err, "conflict"))).toEqual([true, true])
    expect(listMeetings(bench.db).map((meeting) => meeting.id)).toEqual([bench.meetingId])
    expect(stored(bench, bench.meetingId)).toHaveLength(1)
    expect(states(bench)).toEqual(["starting:start", "live:start"])
  })

  test("passes on why speech-to-text is not set up, and neither stores a meeting nor tells of one", () => {
    const bench = openBench()
    const missing = new RpcError("not_configured", "the key assemblyai.apiKey is not set")
    bench.notConfigured = missing

    const refusal = thrownBy(() => bench.session.start(request()))
    const afterRefusal = { meetings: listMeetings(bench.db), events: [...bench.events] }
    bench.notConfigured = null
    const { meetingId } = bench.session.start(request())

    expect(refusal).toBe(missing)
    expect(afterRefusal).toEqual({ meetings: [], events: [] })
    expect(listMeetings(bench.db).map((meeting) => meeting.id)).toEqual([meetingId])
    expect(states(bench)).toEqual(["starting:start", "live:start"])
  })

  test("asks for no provider when the client does its own speech-to-text", () => {
    const bench = openBench()
    bench.notConfigured = new RpcError("not_configured", "the key assemblyai.apiKey is not set")

    bench.session.start(request({ source: "transcript" }))

    expect(bench.providerAsked).toBe(0)
    expect(stateOf(bench)).toBe("live")
  })

  test("goes back to idle when the meeting cannot be stored, and can start once it can", () => {
    const bench = openBench()
    bench.db.exec("CREATE TRIGGER refuse_meeting BEFORE INSERT ON meeting BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const failure = thrownBy(() => bench.session.start(request()))
    bench.db.exec("DROP TRIGGER refuse_meeting")
    const { meetingId } = bench.session.start(request())

    expect(failure).toBeInstanceOf(Error)
    expect(states(bench)).toEqual(["starting:start", "idle:failed", "starting:start", "live:start"])
    expect(listMeetings(bench.db).map((meeting) => meeting.id)).toEqual([meetingId])
  })

  test("is cancelled by a stop that comes while it is starting, and leaves no meeting", () => {
    const bench = openBench()
    bench.onEmit = (event) => {
      if (event.type === "state" && event.state === "starting") bench.session.stop()
    }

    const answer = thrownBy(() => bench.session.start(request()))

    expect(isRpcError(answer, "cancelled")).toBe(true)
    expect(states(bench)).toEqual(["starting:start", "idle:stop"])
    expect(listMeetings(bench.db)).toEqual([])
  })
})

describe("pause and resume", () => {
  test("store that the meeting is paused, and live again", () => {
    const bench = started()

    bench.session.pause()
    const paused = statusOf(bench, bench.meetingId)
    bench.session.resume()

    expect(paused).toBe("paused")
    expect(statusOf(bench, bench.meetingId)).toBe("live")
    expect(states(bench)).toEqual(["starting:start", "live:start", "paused:pause", "live:resume"])
  })

  test("change nothing when the session already is what they ask for", () => {
    const bench = started()

    bench.session.resume()
    bench.session.pause()
    bench.session.pause()

    expect(states(bench)).toEqual(["starting:start", "live:start", "paused:pause"])
  })

  test("a resume that finds speech-to-text no longer set up says so, and the session stays paused", () => {
    const bench = started()
    bench.session.pause()
    bench.notConfigured = new RpcError("not_configured", "the key assemblyai.apiKey is not set")

    const refusal = thrownBy(() => bench.session.resume())

    expect(isRpcError(refusal, "not_configured")).toBe(true)
    expect(stateOf(bench)).toBe("paused")
    expect(statusOf(bench, bench.meetingId)).toBe("paused")
  })
})

describe("finish", () => {
  test("stores the end and that the meeting is finished, and answers with how many lines it holds", async () => {
    const bench = started()
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)
    bench.clock.advance(30 * 60_000)

    const result = await bench.session.finish()

    expect(result).toEqual({ meetingId: bench.meetingId, lines: 2 })
    expect(readMeeting(bench.db, bench.meetingId)).toMatchObject({
      status: "finished",
      endedAt: new Date(START + 30 * 60_000).toISOString(),
      lines: 2
    })
    expect(states(bench).slice(2)).toEqual(["finishing:finish", "idle:finish"])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { meetingId: bench.meetingId, reason: "finish", kept: true, lines: 2 } }])
  })

  test("waits for the last words of the streams, and stores them before the meeting is finished", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)

    const finishing = bench.session.finish()
    await bench.clock.turn()
    const whileWaiting = { state: stateOf(bench), status: statusOf(bench, bench.meetingId) }
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.provider.stream(0).close()
    await bench.clock.turn()
    const oneStillOpen = stateOf(bench)
    bench.provider.stream(1).close()

    expect(await finishing).toEqual({ meetingId: bench.meetingId, lines: 1 })
    expect(whileWaiting).toEqual({ state: "finishing", status: "live" })
    expect(oneStillOpen).toBe("finishing")
    expect(bench.provider.streams.map((stream) => stream.state)).toEqual(["finished", "finished"])
    expect(statusOf(bench, bench.meetingId)).toBe("finished")
  })

  test("gives a stream that does not close two and a half seconds for its last words, then cuts it off", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)

    const finishing = bench.session.finish()
    bench.clock.advance(2_499)
    await bench.clock.turn()
    const early = { state: stateOf(bench), stream: bench.provider.stream(0).state }
    bench.clock.advance(1)
    await bench.clock.turn()

    expect(early).toEqual({ state: "finishing", stream: "finished" })
    expect(stateOf(bench)).toBe("idle")
    expect(await finishing).toEqual({ meetingId: bench.meetingId, lines: 0 })
    expect(bench.provider.stream(0).state).toBe("aborted")
  })

  test("asked again while it waits, gives the same answer as the finish in flight", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)

    const first = bench.session.finish()
    const second = bench.session.finish()
    bench.provider.stream(0).close()

    expect(await Promise.all([first, second])).toEqual([
      { meetingId: bench.meetingId, lines: 0 },
      { meetingId: bench.meetingId, lines: 0 }
    ])
    expect(states(bench).slice(2)).toEqual(["finishing:finish", "idle:finish"])
  })

  test.each(["discard", "stop"] as const)("is cancelled by a %s that comes while it waits, at once", async (input) => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)

    const finishing = bench.session.finish().then(
      () => undefined,
      (err: unknown) => err
    )
    bench.session[input]()

    expect(isRpcError(await finishing, "cancelled")).toBe(true)
    expect(states(bench).slice(2)).toEqual(["finishing:finish", `idle:${input}`])
    expect(statusOf(bench, bench.meetingId)).toBe(input === "stop" ? "interrupted" : "gone")
    expect(bench.provider.stream(0).state).toBe("aborted")
  })

  test("that cannot store the end leaves the session paused, to be finished at another try", async () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.db.exec(
      "CREATE TRIGGER refuse_end BEFORE UPDATE ON meeting WHEN NEW.status = 'finished' BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )

    const failure = await bench.session.finish().then(
      () => undefined,
      (err: unknown) => err
    )
    const afterFailure = { state: stateOf(bench), status: statusOf(bench, bench.meetingId) }
    bench.db.exec("DROP TRIGGER refuse_end")
    const result = await bench.session.finish()

    expect(failure).toBeInstanceOf(Error)
    expect(afterFailure).toEqual({ state: "paused", status: "live" })
    expect(result).toEqual({ meetingId: bench.meetingId, lines: 1 })
    expect(states(bench).slice(2)).toEqual(["finishing:finish", "paused:failed", "finishing:finish", "idle:finish"])
  })
})

describe("discard", () => {
  test("erases the meeting with its lines, whether it was to be kept or not, and has the rest of the core remove what it kept", () => {
    for (const keep of [true, false]) {
      const bench = started({ keep })
      hear(bench, "system", 0, 1_000)
      bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)

      bench.session.discard()

      expect(listMeetings(bench.db)).toEqual([])
      expect(bench.db.all("SELECT 1 FROM meeting_segment")).toEqual([])
      expect(bench.erased).toEqual([bench.meetingId])
      expect(bench.provider.stream(0).state).toBe("aborted")
      expect(states(bench).slice(2)).toEqual(["idle:discard"])
    }
  })

  test("erases the meeting and what was kept of it together or not at all: when the rest fails, the session goes on as it was", () => {
    const bench = started()
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.onMeetingErased = () => {
      throw new Error("could not remove what was kept")
    }

    const failure = thrownBy(() => bench.session.discard())
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)

    expect(failure).toBeInstanceOf(Error)
    expect(stateOf(bench)).toBe("live")
    expect(stored(bench, bench.meetingId)).toHaveLength(2)
  })

  test("drops a microphone line the echo filter still held", () => {
    const bench = started()
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("We ship the okapi census on Friday.", 100, 900)

    bench.session.discard()
    bench.clock.advance(60_000)

    expect(bench.handed).toEqual([])
    expect(bench.events.filter((event) => event.type === "transcript")).toEqual([])
  })

  test("tells which subjects' facts the rest of the core says changed with a kept meeting, once its rows are gone, and of none when none did", () => {
    const quiet = started()
    quiet.session.discard()
    const bench = started()
    bench.changedSubjects = ["entity-eng-101"]
    const meetingsWhenTold: number[] = []
    bench.onEmit = (event) => {
      if (event.type === "facts") meetingsWhenTold.push(listMeetings(bench.db).length)
    }

    bench.session.discard()

    expect(quiet.events.filter((event) => event.type === "facts")).toEqual([])
    expect(bench.events.filter((event) => event.type === "facts")).toEqual([{ type: "facts", subjectIds: ["entity-eng-101"] }])
    expect(meetingsWhenTold).toEqual([0])
  })
})

describe("stop", () => {
  test("leaves the meeting interrupted with the lines it has, and cuts the streams off", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)

    bench.session.stop()

    expect(readMeeting(bench.db, bench.meetingId)).toMatchObject({ status: "interrupted", endedAt: null, lines: 1 })
    expect(bench.provider.streams.map((stream) => stream.state)).toEqual(["aborted", "aborted"])
    expect(states(bench).slice(2)).toEqual(["idle:stop"])
    expect(bench.erased).toEqual([])
  })

  test("stores a microphone line the echo filter still held, since it was heard in full", () => {
    const bench = started()
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("We ship the okapi census on Friday.", 100, 900)
    const before = stored(bench, bench.meetingId)

    bench.session.stop()

    expect(before).toEqual([])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", echo: false }])
  })

  test("cuts the streams off and ends the session even when the meeting cannot be marked, and says that it could not", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.db.exec("CREATE TRIGGER refuse_mark BEFORE UPDATE ON meeting BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const failure = thrownBy(() => bench.session.stop())

    expect(failure).toBeInstanceOf(Error)
    expect(bench.provider.stream(0).state).toBe("aborted")
    expect(stateOf(bench)).toBe("idle")
    // What the stop could not mark is what a process that died leaves: the next start's recovery takes care of it.
    expect(statusOf(bench, bench.meetingId)).toBe("live")
  })

  test("does nothing when no session runs", () => {
    const bench = openBench()

    bench.session.stop()

    expect(bench.events).toEqual([])
  })
})

// A timer that outlives its session acts on a meeting that is over: it opens a stream nobody closes, or stores into nothing.
describe("a session that has ended", () => {
  test.each(["discard", "stop"] as const)(
    "holds no timer once a %s has ended it: neither for the stream it was to open again nor for the line it held",
    (input) => {
      const bench = started()
      hear(bench, "system", 0, 1_000)
      hear(bench, "microphone", 0, 1_000)
      bench.provider.stream(1).final("We ship the okapi census on Friday.", 100, 900)
      bench.provider.stream(0).fail("unavailable")
      const whileLive = bench.clock.pendingTimers

      bench.session[input]()

      // While live: the stream to be opened again, the line held, and the count of the microphone's stream, which is open.
      expect([whileLive, bench.clock.pendingTimers]).toEqual([3, 0])
    }
  )

  test.each(["discard", "stop"] as const)(
    "holds no timer once a %s has cut its finish short: the wait for the streams' last words is over when the call returns",
    async (input) => {
      const bench = started({}, { holdFinish: true })
      hear(bench, "system", 0, 1_000)
      const finishing = bench.session.finish().then(
        () => undefined,
        (err: unknown) => err
      )
      const whileItWaits = bench.clock.pendingTimers

      bench.session[input]()
      const atOnce = bench.clock.pendingTimers

      expect(isRpcError(await finishing, "cancelled")).toBe(true)
      // While it waits: the wait itself, and the count of the stream that was asked to finish, which is open until it closes.
      expect([whileItWaits, atOnce]).toEqual([2, 0])
    }
  )

  test("holds no timer once it has finished, though a line of the microphone still waited when the finish was asked for", async () => {
    const bench = started()
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("We ship the okapi census on Friday.", 100, 900)
    const whileLive = bench.clock.pendingTimers

    await bench.session.finish()

    // While live: the line that waits, and the count of the microphone's stream.
    expect([whileLive, bench.clock.pendingTimers]).toEqual([2, 0])
  })
})

describe("a meeting that is not to be kept", () => {
  /** A session on such a meeting that has stored a line on each channel. */
  function unkept(): Bench & { meetingId: string } {
    const bench = started({ keep: false })
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 100, 900)
    bench.clock.advance(1_000)
    return bench
  }

  function rowsLeft(bench: Bench): number {
    return bench.db.all("SELECT id FROM meeting UNION ALL SELECT meeting_id FROM meeting_segment").length
  }

  test("is used live: its lines are stored and told of while it runs, and none is handed to the rest of the core", () => {
    const bench = unkept()

    expect(stored(bench, bench.meetingId)).toHaveLength(2)
    expect(bench.events.filter((event) => event.type === "transcript")).toHaveLength(2)
    expect(bench.handed).toEqual([])
  })

  test("leaves no row when it is finished, and the answer still says how many lines it held", async () => {
    const bench = unkept()

    const result = await bench.session.finish()

    expect(result).toEqual({ meetingId: bench.meetingId, lines: 2 })
    expect(rowsLeft(bench)).toBe(0)
    expect(logged(bench, "ended")).toMatchObject([{ fields: { reason: "finish", kept: false } }])
  })

  test("leaves no row when it is discarded", () => {
    const bench = unkept()

    bench.session.discard()

    expect(rowsLeft(bench)).toBe(0)
  })

  test("leaves no row when the core stops, nor after the next start has recovered", () => {
    const bench = unkept()

    bench.session.stop()
    const afterStop = rowsLeft(bench)
    sessionOn(bench).recover()

    expect(afterStop).toBe(0)
    expect(rowsLeft(bench)).toBe(0)
  })

  test("leaves no row once the start after a process that died has recovered, whether it died live or paused", () => {
    for (const pauseFirst of [false, true]) {
      const bench = unkept()
      if (pauseFirst) bench.session.pause()
      const leftByTheDead = rowsLeft(bench)

      sessionOn(bench).recover()

      expect(leftByTheDead).toBe(3)
      expect(rowsLeft(bench)).toBe(0)
    }
  })

  // The rest of the core has the database's files cleared of the rows that went, which it can do only once it is told.
  test.each<[string, (bench: Bench) => unknown]>([
    ["finished", (bench) => bench.session.finish()],
    ["discarded", (bench) => bench.session.discard()],
    ["left by a core that stops", (bench) => bench.session.stop()],
    ["found by the start after a process that died", (bench) => sessionOn(bench).recover()]
  ])("tells the rest of the core that it erased the meeting when it is %s", async (_how, erase) => {
    const bench = unkept()

    await erase(bench)

    expect(rowsLeft(bench)).toBe(0)
    expect(bench.erased).toEqual([bench.meetingId])
  })

  test.each<[string, (bench: Bench) => unknown]>([
    ["finished", (bench) => bench.session.finish()],
    ["discarded", (bench) => bench.session.discard()],
    ["left by a core that stops", (bench) => bench.session.stop()]
  ])("tells which answers the rest of the core says went with it when it is %s, once its rows are gone", async (_how, erase) => {
    const bench = unkept()
    bench.changedAnswers = ["answer-quokka", "answer-numbat"]
    const rowsWhenTold: number[] = []
    bench.onEmit = (event) => {
      if (event.type === "answers") rowsWhenTold.push(rowsLeft(bench))
    }

    await erase(bench)

    expect(bench.events.filter((event) => event.type === "answers")).toEqual([
      { type: "answers", answerIds: ["answer-quokka", "answer-numbat"] }
    ])
    expect(rowsWhenTold).toEqual([0])
    expect(bench.events.at(-1)).toMatchObject({ type: "state", state: "idle" })
  })

  test("tells of no answer when none went with it, and of none that a start finds gone: no connection is served yet", async () => {
    const quiet = unkept()
    await quiet.session.finish()
    const found = unkept()
    found.changedAnswers = ["answer-quokka"]
    const toldBefore = found.events.length

    sessionOn(found).recover()

    expect(quiet.events.filter((event) => event.type === "answers")).toEqual([])
    expect(rowsLeft(found)).toBe(0)
    expect(found.events).toHaveLength(toldBefore)
  })

  test("tells of no answer when the erasure fails: the answers are as they were", () => {
    const bench = unkept()
    bench.changedAnswers = ["answer-quokka"]
    bench.db.exec("CREATE TRIGGER refuse_meetings BEFORE DELETE ON meeting BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const failure = thrownBy(() => bench.session.discard())

    expect(failure).toBeInstanceOf(Error)
    expect(rowsLeft(bench)).toBe(3)
    expect(bench.events.filter((event) => event.type === "answers")).toEqual([])
  })

  test("is erased with what the rest of the core does for it or not at all: when that fails at the finish, the rows stay and the session waits", async () => {
    const bench = unkept()
    bench.onMeetingErased = () => {
      throw new Error("could not ask for the files to be cleared")
    }

    const failure = await bench.session.finish().then(
      () => undefined,
      (err: unknown) => err
    )
    const afterFailure = { state: stateOf(bench), rows: rowsLeft(bench) }
    bench.onMeetingErased = () => {}
    const result = await bench.session.finish()

    expect(failure).toBeInstanceOf(Error)
    expect(afterFailure).toEqual({ state: "paused", rows: 3 })
    expect(result).toEqual({ meetingId: bench.meetingId, lines: 2 })
    expect(rowsLeft(bench)).toBe(0)
  })

  test("stays with its rows when the rest of the core fails as the core stops, for the next start to erase", () => {
    const bench = unkept()
    bench.onMeetingErased = () => {
      throw new Error("could not ask for the files to be cleared")
    }

    const failure = thrownBy(() => bench.session.stop())
    const afterStop = { state: stateOf(bench), rows: rowsLeft(bench), streams: bench.provider.streams.map((stream) => stream.state) }
    bench.onMeetingErased = () => {}
    sessionOn(bench).recover()

    expect(failure).toBeInstanceOf(Error)
    expect(afterStop).toEqual({ state: "idle", rows: 3, streams: ["aborted", "aborted"] })
    expect(rowsLeft(bench)).toBe(0)
  })
})

describe("recover", () => {
  test("interrupts every meeting left live or paused, erases those that were not to be kept, and leaves the others alone", () => {
    const bench = openBench()
    const at = (minutes: number): string => new Date(START + minutes * 60_000).toISOString()
    for (const [id, status, keep] of [
      ["meeting-live", "live", true],
      ["meeting-paused", "paused", true],
      ["meeting-unkept", "live", false],
      ["meeting-unkept-paused", "paused", false],
      ["meeting-finished", "finished", true],
      ["meeting-interrupted", "interrupted", true]
    ] as const) {
      insertMeeting(bench.db, { id, title: null, startedAt: at(0), keep })
      setMeetingStatus(bench.db, id, { status, endedAt: status === "finished" ? at(30) : null })
    }

    bench.session.recover()

    expect(
      listMeetings(bench.db)
        .map(({ id, status, endedAt }) => [id, status, endedAt])
        .sort()
    ).toEqual([
      ["meeting-finished", "finished", at(30)],
      ["meeting-interrupted", "interrupted", null],
      ["meeting-live", "interrupted", null],
      ["meeting-paused", "interrupted", null]
    ])
    expect(logged(bench, "recovered")).toMatchObject([{ fields: { interrupted: 2, erased: 2 } }])
    // Of the meetings it erased, and of no other, the rest of the core is told.
    expect([...bench.erased].sort()).toEqual(["meeting-unkept", "meeting-unkept-paused"])
    expect(bench.events).toEqual([])
  })

  test("logs nothing when no meeting was left unfinished", () => {
    const bench = openBench()

    bench.session.recover()

    expect(bench.logger.records).toEqual([])
  })
})

describe("a session that continues an interrupted meeting", () => {
  /** A meeting with two lines, the later ending at 4,400 ms, that the stop of its core left interrupted. */
  function interrupted(): Bench & { meetingId: string } {
    const bench = started()
    hear(bench, "system", 0, 5_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)
    bench.provider.stream(0).final("The heron budget is approved.", 3_000, 4_400)
    bench.session.stop()
    bench.session = sessionOn(bench)
    bench.session.recover()
    return bench
  }

  test("carries on in that meeting: live again, its lines numbered after the stored ones and timed after the last stored end", () => {
    const bench = interrupted()

    const { meetingId } = bench.session.start(request({ continues: bench.meetingId, title: "Another title" }))
    // The capture's sample clock has started over, as it does when the capture itself was started again.
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(1).final("The okapi census moved to Friday.", 200, 1_500)

    expect(meetingId).toBe(bench.meetingId)
    expect(readMeeting(bench.db, meetingId)).toMatchObject({ status: "live", title: TITLE, endedAt: null })
    expect(stored(bench, meetingId).slice(2)).toEqual([
      { seq: 3, channel: "system", startMs: 4_600, endMs: 5_900, text: "The okapi census moved to Friday.", echo: false }
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 2, 3])
    expect(logged(bench, "started").at(-1)).toMatchObject({ fields: { meetingId, continued: true } })
  })

  test("numbers its lines after the highest number the meeting holds, whatever number lies unused below it", () => {
    const bench = interrupted()
    bench.db.run("DELETE FROM meeting_segment WHERE meeting_id = ? AND seq = 1", bench.meetingId)

    bench.session.start(request({ continues: bench.meetingId }))
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(1).final("The okapi census moved to Friday.", 200, 1_500)

    expect(stored(bench, bench.meetingId).map((line) => line.seq)).toEqual([2, 3])
  })

  test("times the words of a client that does its own speech-to-text after the last stored end as well", () => {
    const bench = interrupted()

    bench.session.start(request({ continues: bench.meetingId, source: "transcript" }))
    say(bench, { type: "final", channel: "system", text: "The okapi census moved to Friday.", startMs: 200, endMs: 1_500 })

    expect(stored(bench, bench.meetingId).at(-1)).toMatchObject({ seq: 3, startMs: 4_600, endMs: 5_900 })
  })

  test("has the meeting said to where its stored lines ended, and to a later moment with the first words it hears", () => {
    const bench = interrupted()

    bench.session.start(request({ continues: bench.meetingId, source: "transcript" }))
    const atTheStart = bench.session.saidTo(bench.meetingId)
    say(bench, { type: "partial", channel: "microphone", text: "The okapi census", startMs: 200, endMs: 1_500 })

    expect([atTheStart, bench.session.saidTo(bench.meetingId)]).toEqual([4_400, 5_900])
  })

  // Whole milliseconds are exact in a number only up to its largest safe integer, and the store reads back none beyond it.
  test("takes no line that would end beyond what a number holds exactly once the meeting's own time is added: the meeting stays readable", () => {
    const bench = started({ source: "transcript" })
    const farOff = {
      type: "final",
      channel: "system",
      text: "The rollout starts on Monday.",
      startMs: 100,
      endMs: Number.MAX_SAFE_INTEGER
    } as const
    say(bench, farOff)
    bench.session.stop()
    bench.session = sessionOn(bench)
    bench.session.start(request({ source: "transcript", continues: bench.meetingId }))
    const told = bench.events.length

    const refusals = (["partial", "final"] as const).map((type) =>
      thrownBy(() => say(bench, { type, channel: "system", text: "The heron budget is approved.", startMs: 10, endMs: 20 }))
    )

    expect(refusals.map((refusal) => isRpcError(refusal, "invalid_params"))).toEqual([true, true])
    expect(refusals.map((refusal) => (refusal as Error).message)).toEqual([
      "a line cannot end 9007199254741012 ms into its meeting: no number holds that many exactly",
      "a line cannot end 9007199254741012 ms into its meeting: no number holds that many exactly"
    ])
    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 100, endMs: Number.MAX_SAFE_INTEGER, text: "The rollout starts on Monday.", echo: false }
    ])
    expect(bench.events.slice(told)).toEqual([])
    expect(bench.handed).toHaveLength(1)
    expect(stateOf(bench)).toBe("live")
  })

  test("is refused for a meeting that does not exist, for one that was not interrupted, and as a meeting that is not kept", async () => {
    const bench = interrupted()
    const other = started()
    await other.session.finish()

    const unknown = thrownBy(() => bench.session.start(request({ continues: "meeting-nowhere" })))
    const finished = thrownBy(() => other.session.start(request({ continues: other.meetingId })))
    const unkept = thrownBy(() => bench.session.start(request({ continues: bench.meetingId, keep: false })))

    expect(isRpcError(unknown, "not_found")).toBe(true)
    expect(isRpcError(finished, "conflict")).toBe(true)
    expect(isRpcError(unkept, "conflict")).toBe(true)
    expect(statusOf(bench, bench.meetingId)).toBe("interrupted")
    expect(stateOf(bench)).toBe("idle")
    expect(notices(bench)).toEqual([])
  })
})
