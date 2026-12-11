import { describe, expect, test } from "vitest"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import type { QuestionWatch } from "../../src/live/questions/watch"
import { KurokoError } from "../../src/platform/errors"
import { insertCandidate, insertMeeting, meetingCandidates, meetingLines, type CandidateRecord } from "../../src/store/index"
import {
  hear,
  isRpcError,
  logged,
  MINUTE,
  openBench,
  request,
  say,
  sessionOn,
  START,
  started,
  stateOf,
  statusOf,
  stored,
  thrownBy,
  transcriptEvents,
  type Bench
} from "./support"

type Started = Bench & { meetingId: string }

const QUESTION = "Who owns the heron budget now?"

/** A watch that throws this at every call. */
function failing(fault: Error): QuestionWatch {
  return {
    stored() {
      throw fault
    },
    turnEnded() {
      throw fault
    },
    stop() {
      throw fault
    }
  }
}

/** A candidate of a meeting as a process that died left it, by its id and what had come of it. */
function candidate(meetingId: string, id: string, outcome: "pending" | "judged"): CandidateRecord {
  const judged = outcome === "judged"
  return {
    id,
    meetingId,
    firstSeq: 1,
    lastSeq: 1,
    turnEndMs: 1_450,
    words: 6,
    shape: "wh",
    mark: true,
    names: 0,
    joined: false,
    promptVersion: "trigger-2",
    verdict: judged ? "no" : null,
    kind: null,
    outcome,
    classifyMs: judged ? 300 : null,
    createdAt: new Date(START).toISOString()
  }
}

describe("the watch for questions", () => {
  test("is told each line the session stores and each turn's end, in that order, and nothing of words in progress", () => {
    const bench = started({ source: "transcript" })

    say(bench, { type: "partial", channel: "system", text: "Who owns the heron", startMs: 100, endMs: 600 })
    const afterWordsInProgress = [...bench.watched]
    say(bench, { type: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_400 })
    say(bench, { type: "turnEnd", channel: "system", atMs: 1_450 })
    say(bench, { type: "turnEnd", channel: "microphone", atMs: 1_500 })

    expect(afterWordsInProgress).toEqual([])
    expect(bench.watched).toEqual(["stored:1:system:false", "turnEnded:system:1450", "turnEnded:microphone:1500"])
  })

  test("is handed each line as it was stored, once the clients were told of it and before the rest of the core has it, and a turn's end with its meeting", () => {
    const bench = started({ source: "transcript" })
    const handed: unknown[] = []
    bench.questions = {
      stored: (line) =>
        void handed.push({
          line,
          rows: stored(bench, bench.meetingId).length,
          told: transcriptEvents(bench).filter((event) => event.final).length,
          handedOn: bench.handed.length
        }),
      turnEnded: (meetingId, channel, atMs) => void handed.push({ meetingId, channel, atMs }),
      stop: () => {}
    }

    say(bench, { type: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_400 })
    say(bench, { type: "turnEnd", channel: "system", atMs: 1_450 })

    expect(handed).toEqual([
      { line: meetingLines(bench.db, bench.meetingId)[0], rows: 1, told: 1, handedOn: 0 },
      { meetingId: bench.meetingId, channel: "system", atMs: 1_450 }
    ])
  })

  test("is told a stream's turn end at the meeting's time, by where the audio that stream was sent lies in the meeting", () => {
    const bench = started()
    hear(bench, "microphone", 0, 2_000)
    // The other side's audio begins half a second into the meeting, so its stream's own clock starts there.
    hear(bench, "system", 500, 2_000)

    bench.provider.stream(1).final(QUESTION, 10, 60)
    bench.provider.stream(1).turnEnd(80)
    bench.provider.stream(0).turnEnd(100)

    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "system", startMs: 510, endMs: 560 }])
    expect(bench.watched).toEqual(["stored:1:system:false", "turnEnded:system:580", "turnEnded:microphone:100"])
  })

  test("is told the last line and the turn's end of a stream replaced at its provider's time limit: what it says still counts", () => {
    const bench = started({}, { maxStreamMs: 20 * MINUTE, holdFinish: true })
    hear(bench, "system", 0, 100)
    const replaced = bench.provider.stream(0)

    // No turn ended in time, so the next frame has the stream replaced while it still owes its last words.
    bench.clock.advance(20 * MINUTE)
    hear(bench, "system", 100, 200)
    replaced.final(QUESTION, 0, 90)
    replaced.turnEnd(95)

    expect(bench.provider.streams).toHaveLength(2)
    expect(bench.watched).toEqual(["stored:1:system:false", "turnEnded:system:95"])
  })

  test("is told a stream's turn end first: before the session reads the key terms again, and before it replaces the stream near its limit", () => {
    const bench = started({}, { maxStreamMs: 20 * MINUTE })
    const reads: number[] = []
    bench.keyterms = () => {
      reads.push(bench.clock.monotonic())
      return []
    }
    hear(bench, "system", 0, 100)
    const whenTold: { reads: number; streams: number }[] = []
    bench.questions = {
      stored: () => {},
      turnEnded: () => void whenTold.push({ reads: reads.length, streams: bench.provider.streams.length }),
      stop: () => {}
    }

    // A minute after the stream opened, its key terms are read again at a turn's end; at its limit less 5 minutes, it is replaced.
    bench.clock.advance(MINUTE)
    bench.provider.stream(0).turnEnd(80)
    bench.clock.advance(14 * MINUTE)
    bench.provider.stream(0).turnEnd(90)

    expect(whenTold).toEqual([
      { reads: 1, streams: 1 },
      { reads: 2, streams: 1 }
    ])
    expect([reads, bench.provider.streams.length]).toEqual([[0, MINUTE, 15 * MINUTE], 2])
  })

  test("is told a client's turn end after the time of the meeting it continues", () => {
    const bench = started({ source: "transcript" })
    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 3_000, endMs: 4_400 })
    bench.session.stop()
    bench.session = sessionOn(bench)
    bench.session.recover()
    bench.session.start(request({ source: "transcript", continues: bench.meetingId }))
    const told = bench.watched.length

    say(bench, { type: "turnEnd", channel: "system", atMs: 1_600 })

    expect(bench.watched.slice(told)).toEqual(["turnEnded:system:6000"])
  })

  test("is told of the lines of a meeting that is not kept, and of an echo, with its flag", () => {
    const bench = started({ source: "transcript", keep: false })

    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 200, endMs: 1_200 })
    say(bench, { type: "final", channel: "microphone", text: "the rollout starts on Monday", startMs: 250, endMs: 1_300 })
    bench.clock.advance(ECHO_HOLD_MS)

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", echo: false },
      { seq: 2, channel: "microphone", echo: true }
    ])
    expect(bench.watched).toEqual(["stored:1:system:false", "stored:2:microphone:true"])
    expect(bench.handed).toEqual([])
  })

  test("is told nothing of what the streams say while the session is paused, and is told again once it is resumed", () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 2_000)

    bench.session.pause()
    const closing = bench.provider.stream(0)
    closing.final(QUESTION, 100, 900)
    closing.turnEnd(950)
    closing.close()
    bench.session.resume()
    hear(bench, "system", 2_000, 4_000)
    bench.provider.stream(1).final("The rollout starts on Monday.", 100, 900)

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", startMs: 100 },
      { seq: 2, channel: "system", startMs: 2_100 }
    ])
    expect(bench.watched).toEqual(["stop", "stored:2:system:false"])
  })

  test("is told to stop as a finish begins, and nothing of the last words the finish waits for nor of the lines the echo filter held", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 2_000)
    hear(bench, "microphone", 0, 2_000)
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 100, 900)

    const finished = bench.session.finish()
    const asItBegins = [...bench.watched]
    bench.provider.stream(0).final(QUESTION, 1_000, 1_900)
    bench.provider.stream(0).turnEnd(1_950)
    for (const stream of bench.provider.streams) stream.close()
    await finished

    expect(asItBegins).toEqual(["stop"])
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "microphone" },
      { seq: 2, channel: "system" }
    ])
    // Once more as the session ends, which a finish, a discard and a stop all do.
    expect(bench.watched).toEqual(["stop", "stop"])
  })

  test.each<[string, (bench: Started) => void, string]>([
    ["a pause", (bench) => bench.session.pause(), "paused"],
    ["a key changed under it", (bench) => bench.session.keyChanged("assemblyai"), "paused"],
    ["a stream refused its key", (bench) => bench.provider.stream(0).fail("auth", 4001), "paused"],
    ["a discard", (bench) => bench.session.discard(), "idle"],
    ["a stop", (bench) => bench.session.stop(), "idle"]
  ])("is told to stop on %s", (_way, input, state) => {
    const bench = started()
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(0).final(QUESTION, 100, 900)

    input(bench)

    expect(stateOf(bench)).toBe(state)
    expect(bench.watched).toEqual(["stored:1:system:false", "stop"])
  })

  test("is told to stop on a pause only once the words a failed stream owed are stored, so that it holds nothing said before the pause", () => {
    const bench = started()
    hear(bench, "system", 0, 2_000)
    bench.provider.stream(0).partial(QUESTION, 100, 1_400)

    // A refused key pauses the session, which stores what the stream had said in progress while it is still live.
    bench.provider.stream(0).fail("auth", 4001)

    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "system", startMs: 100, endMs: 1_400 }])
    expect(bench.watched).toEqual(["stored:1:system:false", "stop"])
  })

  test("cannot hold the session up: what it throws is logged, and the line is stored, told of and handed on all the same", () => {
    const bench = started({ source: "transcript" })
    bench.questions = failing(new KurokoError("the watch fell over"))

    say(bench, { type: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_400 })
    say(bench, { type: "turnEnd", channel: "system", atMs: 1_450 })
    bench.session.pause()
    bench.session.resume()
    bench.session.stop()

    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "system" }])
    expect(transcriptEvents(bench).map(({ seq, final }) => [seq, final])).toEqual([[1, true]])
    expect(bench.handed.map((line) => line.seq)).toEqual([1])
    expect([stateOf(bench), statusOf(bench, bench.meetingId)]).toEqual(["idle", "interrupted"])
    // The line, the turn's end, the pause and the stop.
    expect(logged(bench, "questions_failed").map(({ level, fields }) => [level, fields])).toEqual(
      Array.from({ length: 4 }, () => ["error", { error: "KurokoError", message: "the watch fell over" }])
    )
  })
})

describe("a client's turn end", () => {
  // Whole milliseconds are exact in a number only up to its largest safe integer, and the watch is told of none beyond it.
  test("is refused with invalid_params when the meeting's own time puts it beyond what a number holds exactly, and nothing is told of it", () => {
    const bench = started({ source: "transcript" })
    say(bench, {
      type: "final",
      channel: "system",
      text: "The rollout starts on Monday.",
      startMs: 100,
      endMs: Number.MAX_SAFE_INTEGER - 100
    })
    bench.session.stop()
    bench.session = sessionOn(bench)
    bench.session.start(request({ source: "transcript", continues: bench.meetingId }))
    const told = bench.watched.length

    say(bench, { type: "turnEnd", channel: "system", atMs: 100 })
    const refusal = thrownBy(() => say(bench, { type: "turnEnd", channel: "system", atMs: 101 }))

    expect(isRpcError(refusal, "invalid_params")).toBe(true)
    expect((refusal as Error).message).toBe("a turn cannot end 9007199254740992 ms into its meeting: no number holds that many exactly")
    expect(bench.watched.slice(told)).toEqual(["turnEnded:system:9007199254740991"])
    expect(stateOf(bench)).toBe("live")
  })
})

describe("a start after a process that died", () => {
  test("marks as stopped the candidates that process left pending, and logs how many", () => {
    const bench = openBench()
    insertMeeting(bench.db, { id: "meeting-left", title: null, startedAt: new Date(START).toISOString(), keep: true })
    insertCandidate(bench.db, candidate("meeting-left", "candidate-1", "pending"))
    insertCandidate(bench.db, candidate("meeting-left", "candidate-2", "judged"))
    insertCandidate(bench.db, candidate("meeting-left", "candidate-3", "pending"))

    bench.session.recover()

    expect(meetingCandidates(bench.db, "meeting-left").map(({ id, outcome, verdict }) => [id, outcome, verdict])).toEqual([
      ["candidate-1", "stopped", null],
      ["candidate-2", "judged", "no"],
      ["candidate-3", "stopped", null]
    ])
    expect(logged(bench, "candidates_settled").map(({ level, fields }) => [level, fields])).toEqual([["info", { rows: 2 }]])
  })

  test("logs nothing of the candidates when none was left pending", () => {
    const bench = openBench()
    insertMeeting(bench.db, { id: "meeting-left", title: null, startedAt: new Date(START).toISOString(), keep: true })
    insertCandidate(bench.db, candidate("meeting-left", "candidate-1", "judged"))

    bench.session.recover()

    expect(meetingCandidates(bench.db, "meeting-left").map(({ outcome }) => outcome)).toEqual(["judged"])
    expect(logged(bench, "candidates_settled")).toEqual([])
  })
})
