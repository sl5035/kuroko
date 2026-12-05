import { describe, expect, test } from "vitest"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { reconnectDelayMs } from "../../src/live/session"
import { meetingLines } from "../../src/store/index"
import {
  framesSent,
  hear,
  isRpcError,
  logged,
  notices,
  OTHER_CONNECTION,
  request,
  say,
  sessionOn,
  START,
  started,
  stateOf,
  stored,
  thrownBy,
  TITLE,
  transcriptEvents,
  type Bench
} from "./support"

type Started = Bench & { meetingId: string }

/** A session that has heard two seconds of audio on each channel: stream 0 is the system's, stream 1 the microphone's. */
function listening(): Started {
  const bench = started()
  hear(bench, "system", 0, 2_000)
  hear(bench, "microphone", 0, 2_000)
  return bench
}

describe("what a stream says", () => {
  test("in progress is told of with the meeting's times and no number, and is never stored", () => {
    const bench = listening()

    bench.provider.stream(0).partial("The rollout", 200, 600)
    bench.provider.stream(0).partial("The rollout starts on", 200, 900)

    expect(transcriptEvents(bench)).toEqual([
      {
        type: "transcript",
        meetingId: bench.meetingId,
        seq: null,
        channel: "system",
        text: "The rollout",
        final: false,
        startMs: 200,
        endMs: 600,
        echo: false
      },
      {
        type: "transcript",
        meetingId: bench.meetingId,
        seq: null,
        channel: "system",
        text: "The rollout starts on",
        final: false,
        startMs: 200,
        endMs: 900,
        echo: false
      }
    ])
    expect(stored(bench, bench.meetingId)).toEqual([])
    expect(bench.handed).toEqual([])
  })

  test("as a finished line is stored under the next number, told of with that number, and handed to the rest of the core", () => {
    const bench = listening()
    const words = [
      { text: "The", startMs: 200, endMs: 300 },
      { text: "rollout", startMs: 320, endMs: 900 }
    ]

    bench.provider.stream(0).partial("The rollout", 200, 600)
    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900, words)
    // A provider that gives no times for its words: the line is stored with none.
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900, [])

    const line = {
      meetingId: bench.meetingId,
      seq: 1,
      channel: "system",
      startMs: 200,
      endMs: 900,
      text: "The rollout starts on Monday.",
      words,
      echo: false,
      createdAt: new Date(START).toISOString()
    }
    expect(meetingLines(bench.db, bench.meetingId)).toEqual([
      line,
      { ...line, seq: 2, startMs: 1_000, endMs: 1_900, text: "The heron budget is approved.", words: null }
    ])
    expect(bench.handed).toEqual(meetingLines(bench.db, bench.meetingId))
    expect(transcriptEvents(bench).slice(1)).toEqual([
      {
        type: "transcript",
        meetingId: bench.meetingId,
        seq: 1,
        channel: "system",
        text: line.text,
        final: true,
        startMs: 200,
        endMs: 900,
        echo: false
      },
      {
        type: "transcript",
        meetingId: bench.meetingId,
        seq: 2,
        channel: "system",
        text: "The heron budget is approved.",
        final: true,
        startMs: 1_000,
        endMs: 1_900,
        echo: false
      }
    ])
  })

  test("without any words in it is dropped, in progress or finished", () => {
    const bench = listening()

    bench.provider.stream(0).partial("", 200, 600)
    bench.provider.stream(0).final("  \n", 200, 900)
    bench.provider.stream(1).final("", 200, 900)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(transcriptEvents(bench)).toEqual([])
    expect(stored(bench, bench.meetingId)).toEqual([])
  })
})

// Whole milliseconds are exact in a number only up to its largest safe integer, and the store reads back none beyond it.
describe("a time that no number holds exactly", () => {
  const HELD = {
    seq: 1,
    channel: "system",
    startMs: 100,
    endMs: Number.MAX_SAFE_INTEGER,
    text: "The rollout starts on Monday.",
    echo: false
  }

  /** A session that carries on, with audio on both channels, a meeting whose one line ends at the largest such number. */
  function carriedOnAtTheLimit(): Started {
    const bench = started({ source: "transcript" })
    say(bench, { type: "final", channel: "system", text: HELD.text, startMs: HELD.startMs, endMs: HELD.endMs })
    bench.session.stop()
    bench.session = sessionOn(bench)
    bench.session.start(request({ continues: bench.meetingId }))
    hear(bench, "system", 0, 2_000)
    hear(bench, "microphone", 0, 2_000)
    return bench
  }

  test("from a stream has its line refused, in progress or finished, before anything is stored or told: the failure is logged by name", () => {
    const bench = carriedOnAtTheLimit()
    const stream = bench.provider.stream(0)
    const told = bench.events.length

    stream.partial("The heron budget", 1_000, 1_500)
    stream.final("The heron budget is approved.", 1_000, 1_900)

    expect(stored(bench, bench.meetingId)).toEqual([HELD])
    expect(bench.events.slice(told)).toEqual([])
    expect(logged(bench, "event_failed").map((record) => record.fields.error)).toEqual(["RpcError", "RpcError"])
    expect(logged(bench, "emit_failed")).toEqual([])
    expect(stateOf(bench)).toBe("live")
  })

  test("from the microphone's stream is refused before the line waits for the echo filter, where a finish would find it and store it", async () => {
    const bench = carriedOnAtTheLimit()

    bench.provider.stream(1).final("The okapi team is on call.", 100, 900)
    const { lines } = await bench.session.finish()

    expect(lines).toBe(1)
    expect(stored(bench, bench.meetingId)).toEqual([HELD])
    expect(logged(bench, "event_failed").map((record) => record.fields.error)).toEqual(["RpcError"])
  })
})

describe("a finished line", () => {
  test("is stored before it is told of: it is in the database when the client hears of it, and stays there when telling fails", () => {
    const bench = listening()
    const storedWhenTold: number[][] = []
    bench.onEmit = (event) => {
      if (event.type !== "transcript") return
      storedWhenTold.push(stored(bench, bench.meetingId).map((line) => line.seq))
      throw new Error("the client is gone")
    }

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900)
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)

    expect(storedWhenTold).toEqual([[1], [1, 2]])
    expect(stored(bench, bench.meetingId)).toHaveLength(2)
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 2])
    expect(logged(bench, "emit_failed")).toEqual([
      { level: "error", scope: "live", event: "emit_failed", fields: { event: "transcript", error: "Error", code: undefined } },
      { level: "error", scope: "live", event: "emit_failed", fields: { event: "transcript", error: "Error", code: undefined } }
    ])
  })

  test("stays stored when the rest of the core fails to take it, and the session goes on", () => {
    const bench = listening()
    bench.onLineStored = (line) => {
      if (line.seq === 1) throw new Error("could not take the line")
    }

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900)
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)

    expect(stored(bench, bench.meetingId)).toHaveLength(2)
    expect(bench.handed.map((line) => line.seq)).toEqual([2])
    expect(logged(bench, "line_handler_failed")).toMatchObject([{ fields: { meetingId: bench.meetingId, seq: 1, error: "Error" } }])
    expect(stateOf(bench)).toBe("live")
  })

  test("that cannot be stored throws nothing into the stream that said it: the failure is logged by name", () => {
    const bench = listening()
    bench.db.exec("CREATE TRIGGER refuse_line BEFORE INSERT ON meeting_segment BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const thrown = thrownBy(() => bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900))
    bench.db.exec("DROP TRIGGER refuse_line")
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)

    expect(thrown).toBeUndefined()
    expect(logged(bench, "event_failed")).toMatchObject([{ level: "error", fields: { error: "Error" } }])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, text: "The heron budget is approved." }])
    expect(transcriptEvents(bench).map((event) => event.seq)).toEqual([1])
  })
})

describe("a microphone line", () => {
  test("waits a second in the echo filter before it is stored, while the other side's line is stored at once", () => {
    const bench = listening()

    bench.provider.stream(1).final("We ship the okapi census on Friday.", 200, 900)
    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)
    bench.clock.advance(999)
    const early = stored(bench, bench.meetingId)
    bench.clock.advance(1)

    // The other side's line is stored first and still comes second: it was said after the microphone's.
    expect(early).toMatchObject([{ seq: 2, channel: "system" }])
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "microphone", startMs: 200, endMs: 900, echo: false },
      { seq: 2, channel: "system", echo: false }
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([2, 1])
  })

  test("that repeats what the other side said at the same time is stored and told of marked as an echo, and not handed on", async () => {
    const bench = listening()

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 1_200)
    bench.provider.stream(1).final("the rollout starts on Monday", 250, 1_300)
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 1_400, 1_900)
    bench.clock.advance(ECHO_HOLD_MS)
    await bench.session.finish()

    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 200, endMs: 1_200, text: "The rollout starts on Monday.", echo: false },
      { seq: 2, channel: "microphone", startMs: 250, endMs: 1_300, text: "the rollout starts on Monday", echo: true },
      { seq: 3, channel: "microphone", startMs: 1_400, endMs: 1_900, text: "We ship the okapi census on Friday.", echo: false }
    ])
    expect(transcriptEvents(bench).map(({ seq, echo }) => [seq, echo])).toEqual([
      [1, false],
      [2, true],
      [3, false]
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 3])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 3, echoes: 1 } }])
  })

  test("is marked as an echo also when the other side's words arrive after it, within its wait", () => {
    const bench = listening()

    bench.provider.stream(1).final("the rollout starts on Monday", 250, 1_300)
    bench.clock.advance(ECHO_HOLD_MS - 1)
    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 1_200)
    bench.clock.advance(1)

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", echo: false },
      { seq: 2, channel: "microphone", echo: true }
    ])
  })

  test("in progress is told of marked as an echo as soon as it looks like one", () => {
    const bench = listening()

    bench.provider.stream(0).partial("The rollout starts on", 200, 900)
    bench.provider.stream(1).partial("the rollout starts", 250, 800)
    bench.provider.stream(1).partial("the rollout starts whenever the okapi census is done", 250, 1_900)

    expect(transcriptEvents(bench).map(({ channel, echo }) => [channel, echo])).toEqual([
      ["system", false],
      ["microphone", true],
      ["microphone", false]
    ])
  })

  test("that still waits when the session is finished is judged at once and stored before the meeting ends", async () => {
    const bench = listening()
    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 1_200)
    bench.provider.stream(1).final("the rollout starts on Monday", 250, 1_300)

    const finishing = bench.session.finish()
    // Asked to finish, the microphone's stream says its last words before it closes.
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 1_400, 1_900)
    const result = await finishing

    expect(result).toEqual({ meetingId: bench.meetingId, lines: 3 })
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", echo: false },
      { seq: 2, channel: "microphone", echo: true },
      { seq: 3, channel: "microphone", echo: false }
    ])
  })

  test("that cannot be stored when its wait is over stays held, with the lines after it, and is tried again a second later", () => {
    const bench = listening()
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 200, 900)
    bench.clock.advance(ECHO_HOLD_MS / 2)
    bench.provider.stream(1).final("Nobody has counted the herons.", 1_000, 1_900)
    bench.db.exec("CREATE TRIGGER refuse_line BEFORE INSERT ON meeting_segment BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    bench.clock.advance(ECHO_HOLD_MS / 2)
    // The second line's own wait runs out meanwhile: it stays behind the first, and nothing is tried before the second is up.
    bench.clock.advance(ECHO_HOLD_MS - 1)
    const beforeTheNextTry = { stored: stored(bench, bench.meetingId), failures: logged(bench, "event_failed").length }
    bench.db.exec("DROP TRIGGER refuse_line")
    bench.clock.advance(1)

    expect(beforeTheNextTry).toEqual({ stored: [], failures: 1 })
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, startMs: 200, endMs: 900 },
      { seq: 2, startMs: 1_000, endMs: 1_900 }
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 2])
    expect(logged(bench, "event_failed")).toHaveLength(1)
  })

  /** A session whose microphone has said three lines that still wait in the echo filter, the first of which the database refuses. */
  function withRefusedFirstLine(): Started {
    const bench = listening()
    for (const [text, startMs] of [
      ["First the okapi census.", 200],
      ["Then the heron budget.", 800],
      ["Nobody has counted the herons.", 1_400]
    ] as const) {
      bench.provider.stream(1).final(text, startMs, startMs + 500)
    }
    bench.db.exec(
      "CREATE TRIGGER refuse_first BEFORE INSERT ON meeting_segment WHEN NEW.text LIKE 'First%' BEGIN SELECT RAISE(ABORT, 'refused'); END"
    )
    return bench
  }

  test("that the database refuses when the session is finished stays held with the lines after it: the next finish stores them all", async () => {
    const bench = withRefusedFirstLine()

    const failure = await bench.session.finish().then(
      () => undefined,
      (err: unknown) => err
    )
    const afterFailure = { state: stateOf(bench), stored: stored(bench, bench.meetingId) }
    bench.db.exec("DROP TRIGGER refuse_first")
    const result = await bench.session.finish()

    expect(failure).toBeInstanceOf(Error)
    expect(afterFailure).toEqual({ state: "paused", stored: [] })
    expect(result).toEqual({ meetingId: bench.meetingId, lines: 3 })
    expect(stored(bench, bench.meetingId).map((line) => [line.seq, line.text])).toEqual([
      [1, "First the okapi census."],
      [2, "Then the heron budget."],
      [3, "Nobody has counted the herons."]
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 2, 3])
  })

  // A session that stops has no later try to leave a line to: each line it still holds gets its own.
  test("that the database refuses when the session is stopped does not take the lines after it with it", () => {
    const bench = withRefusedFirstLine()

    const thrown = thrownBy(() => bench.session.stop())

    expect(thrown).toBeUndefined()
    expect(stored(bench, bench.meetingId).map((line) => [line.seq, line.text])).toEqual([
      [1, "Then the heron budget."],
      [2, "Nobody has counted the herons."]
    ])
    expect(logged(bench, "event_failed")).toMatchObject([{ level: "error", fields: { error: "Error" } }])
    expect([stateOf(bench), bench.provider.streams.map((stream) => stream.state)]).toEqual(["idle", ["aborted", "aborted"]])
  })

  test("that still waits when the session is paused is stored once its wait is over", () => {
    const bench = listening()
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 200, 900)

    bench.session.pause()
    const atPause = stored(bench, bench.meetingId)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(atPause).toEqual([])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", echo: false }])
  })
})

// A microphone line is stored a second or more after it was said, and a line of the other side at once: stored in that
// order, a quick answer would come before its question in everything that reads a meeting by its numbers.
describe("the number of a line", () => {
  test("goes by when the line was said: a microphone line that still waits comes before a line the other side began after it", () => {
    const bench = listening()

    bench.provider.stream(1).final("Are we still cutting over on Monday?", 200, 900)
    bench.clock.advance(600)
    bench.provider.stream(0).final("Yes, Monday stands.", 1_000, 1_500)
    const whileItWaits = stored(bench, bench.meetingId)
    bench.clock.advance(ECHO_HOLD_MS - 600)

    expect(whileItWaits).toMatchObject([{ seq: 2, channel: "system", startMs: 1_000 }])
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "microphone", startMs: 200, endMs: 900, echo: false },
      { seq: 2, channel: "system", startMs: 1_000, endMs: 1_500 }
    ])
    expect(transcriptEvents(bench).map(({ seq, channel }) => [seq, channel])).toEqual([
      [2, "system"],
      [1, "microphone"]
    ])
  })

  test("is the lower for a line of the other side that began before a microphone line that waits", () => {
    const bench = listening()

    bench.provider.stream(1).final("We ship the okapi census on Friday.", 1_200, 1_900)
    // Their line began first and was finished later: their provider took longer to hear the end of the turn.
    bench.provider.stream(0).final("The heron budget is approved.", 300, 1_500)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", startMs: 300 },
      { seq: 2, channel: "microphone", startMs: 1_200 }
    ])
  })

  test("keeps the microphone's lines in their own order when a line of the other side falls between two that wait", () => {
    const bench = listening()
    const microphone = bench.provider.stream(1)

    microphone.final("Are we still cutting over on Monday?", 200, 700)
    microphone.final("And who is on call that night?", 1_400, 1_900)
    bench.provider.stream(0).final("Yes, Monday stands.", 800, 1_300)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(stored(bench, bench.meetingId).map(({ seq, channel, startMs }) => [seq, channel, startMs])).toEqual([
      [1, "microphone", 200],
      [2, "system", 800],
      [3, "microphone", 1_400]
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([2, 1, 3])
  })

  test("is the same whether a client sends a meeting's lines at their own times or all at once", async () => {
    const said = [
      { type: "final", channel: "microphone", text: "Are we still cutting over on Monday?", startMs: 1_000, endMs: 4_000 },
      { type: "final", channel: "system", text: "Yes, Monday stands.", startMs: 4_200, endMs: 4_700 },
      { type: "final", channel: "microphone", text: "And who is on call that night?", startMs: 6_000, endMs: 8_000 },
      { type: "final", channel: "system", text: "The okapi team is.", startMs: 8_200, endMs: 8_900 }
    ] as const
    const [atOnce, paced] = [started({ source: "transcript" }), started({ source: "transcript" })]

    for (const line of said) say(atOnce, line)
    for (const line of said) {
      // Each line is sent 600 ms after it ended, as a provider's own delay would have it.
      paced.clock.advance(line.endMs + 600 - paced.clock.monotonic())
      say(paced, line)
    }
    await atOnce.session.finish()
    await paced.session.finish()

    const numbered = (bench: Started): unknown[] => stored(bench, bench.meetingId).map(({ seq, text }) => [seq, text])
    expect(numbered(atOnce)).toEqual(said.map((line, index) => [index + 1, line.text]))
    expect(numbered(paced)).toEqual(numbered(atOnce))
  })

  test("is not used up by a line that could not be stored: the next line takes it", () => {
    const bench = listening()
    bench.db.exec("CREATE TRIGGER refuse_line BEFORE INSERT ON meeting_segment BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")
    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900)
    bench.db.exec("DROP TRIGGER refuse_line")

    bench.provider.stream(0).final("The heron budget is approved.", 1_000, 1_900)

    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 1_000 }])
  })
})

// A stream that is reopened is sent its channel's last five seconds at once, and a provider takes them only a quarter
// faster than they were said: for a while its words come seconds after the microphone's words of the same moment.
describe("a microphone line while the system channel's stream runs behind", () => {
  /** Sends both channels' audio from one moment to another as it is spoken: a frame of each, then 20 ms on the clock. */
  function hearBoth(bench: Bench, fromMs: number, toMs: number): void {
    for (let ms = fromMs; ms < toMs; ms += 20) {
      hear(bench, "system", ms, ms + 20)
      hear(bench, "microphone", ms, ms + 20)
      bench.clock.advance(20)
    }
  }

  test("is held until the reopened stream can have heard its end, so the echo of words that stream says late is marked and kept from the rest of the core", () => {
    const bench = started()
    hearBoth(bench, 0, 8_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    // The system channel's stream fails, and is reopened half a second later with five seconds to hear again.
    system.fail("unavailable", 1006)
    hearBoth(bench, 8_000, 11_000)
    // The other side spoke from 9.0 to 10.5 s; the microphone picked that up, and its own stream says so without delay.
    microphone.final("the heron budget is approved", 9_050, 10_550)
    hearBoth(bench, 11_000, 14_000)
    const beforeTheirWords = stored(bench, bench.meetingId)
    // The reopened stream began at 3.5 s of the meeting and is 3.5 s behind: only now does it say what was said then.
    bench.provider.stream(2).final("The heron budget is approved.", 5_500, 7_000)
    // It can have heard the line's end 3.6 s after that was said, so the line waits 3.6 s longer than its usual second.
    hearBoth(bench, 14_000, 15_580)
    const justBefore = stored(bench, bench.meetingId).map((line) => line.channel)
    hearBoth(bench, 15_580, 15_600)

    expect(beforeTheirWords).toEqual([])
    expect(justBefore).toEqual(["system"])
    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 9_000, endMs: 10_500, text: "The heron budget is approved.", echo: false },
      { seq: 2, channel: "microphone", startMs: 9_050, endMs: 10_550, text: "the heron budget is approved", echo: true }
    ])
    expect(bench.handed.map((line) => line.seq)).toEqual([1])
  })

  test("that arrives while the failed stream still waits to be reopened is judged by the stream that is then opened", () => {
    const bench = started()
    hearBoth(bench, 0, 2_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    system.fail("unavailable", 1006)
    hearBoth(bench, 2_000, 2_100)
    microphone.final("the heron budget is approved", 1_050, 1_900)
    // Reopened at 2.5 s with all the audio there was, the new stream can have heard the line's end by 4,020 ms: 2,140 ms
    // after it was said, which the line waits on top of its usual second.
    hearBoth(bench, 2_100, 4_500)
    bench.provider.stream(2).final("The heron budget is approved.", 1_000, 1_850)
    hearBoth(bench, 4_500, 5_220)
    const justBefore = stored(bench, bench.meetingId).map((line) => line.channel)
    hearBoth(bench, 5_220, 5_240)

    expect(justBefore).toEqual(["system"])
    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", echo: false },
      { seq: 2, channel: "microphone", startMs: 1_050, endMs: 1_900, echo: true }
    ])
  })

  test("is held for the audio the reopened stream was sent again, and no longer for a stretch of the meeting that stream was sent none of", () => {
    const bench = started()
    // The other side's audio stops at 2 s and comes back at 32 s, as when their capture starts over.
    hearBoth(bench, 0, 2_000)
    hear(bench, "microphone", 2_000, 32_000, { realTime: true })
    hearBoth(bench, 32_000, 35_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    // Their stream fails, and is reopened half a second later with the five seconds kept for it, from either side of the gap.
    system.fail("unavailable", 1006)
    hearBoth(bench, 35_000, 35_500)
    const sentAgain = framesSent(bench.provider.stream(2))
    microphone.final("We ship the okapi census on Friday.", 34_500, 35_500)
    // Five seconds of audio take the stream four, so it can have heard the line's end by 39.5 s: 4,020 ms after that was
    // said. The half minute nobody sent it takes it no time.
    hearBoth(bench, 35_500, 40_500)
    bench.clock.advance(19)
    const justBefore = stored(bench, bench.meetingId)
    bench.clock.advance(1)

    expect([sentAgain[0], sentAgain[74], sentAgain[75], sentAgain.at(-1)]).toEqual([500, 1_980, 32_000, 35_480])
    expect(justBefore).toEqual([])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", startMs: 34_500, endMs: 35_500, echo: false }])
  })

  test("is held no longer than the reopened stream takes for what it was sent, when the other side's audio has stopped since", () => {
    const bench = started()
    hearBoth(bench, 0, 8_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    // Their audio stops as their stream fails: reopened half a second later, the stream is sent the five seconds up to 8 s.
    system.fail("unavailable", 1006)
    hear(bench, "microphone", 8_000, 12_000, { realTime: true })
    microphone.final("We ship the okapi census on Friday.", 11_000, 12_000)
    // It has taken all of that by 12.5 s, 520 ms after the line's end was said: the line waits so much and its usual second.
    bench.clock.advance(1_519)
    const justBefore = stored(bench, bench.meetingId)
    bench.clock.advance(1)

    expect(framesSent(bench.provider.stream(2))).toHaveLength(250)
    expect(justBefore).toEqual([])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", startMs: 11_000, endMs: 12_000, echo: false }])
  })

  test("that ends where the other side's audio is missing is held for what the reopened stream was sent of the meeting before that", () => {
    const bench = started()
    // The other side's audio is missing from 6 to 7 s.
    hearBoth(bench, 0, 6_000)
    hear(bench, "microphone", 6_000, 7_000, { realTime: true })
    hearBoth(bench, 7_000, 8_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    system.fail("unavailable", 1006)
    hearBoth(bench, 8_000, 8_200)
    microphone.final("We ship the okapi census on Friday.", 5_500, 6_500)
    // Reopened at 8.5 s, their stream is sent the audio of 2.5 to 6 s and of 7 to 8.5 s. What lies before the line's end is
    // three and a half seconds, which take it 2.8 s: it can have heard that end by 11.3 s, 4,820 ms after it was said.
    hearBoth(bench, 8_200, 14_000)
    bench.clock.advance(19)
    const justBefore = stored(bench, bench.meetingId)
    bench.clock.advance(1)

    expect(justBefore).toEqual([])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", startMs: 5_500, endMs: 6_500, echo: false }])
  })

  test("is no longer held once the session is paused for a system channel that keeps failing: no stream is left to wait for", () => {
    const bench = started()
    hearBoth(bench, 0, 1_000)
    const microphone = bench.provider.stream(1)
    bench.provider.stream(0).fail("unavailable")
    for (const failure of [1, 2, 3]) {
      hearBoth(bench, bench.clock.monotonic(), bench.clock.monotonic() + reconnectDelayMs(failure))
      bench.provider.last().fail("unavailable")
    }

    // The fourth failure came at 4.5 s, and the stream is not to be reopened before 8.5 s.
    hearBoth(bench, 4_500, 4_600)
    microphone.final("We ship the okapi census on Friday.", 3_000, 4_400)
    hearBoth(bench, 4_600, 8_500)
    const whileItWaits = { stored: stored(bench, bench.meetingId), state: stateOf(bench) }
    bench.provider.last().fail("unavailable")
    bench.clock.advance(ECHO_HOLD_MS)

    expect(whileItWaits).toEqual({ stored: [], state: "live" })
    expect(stateOf(bench)).toBe("paused")
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, channel: "microphone", startMs: 3_000, endMs: 4_400, echo: false }])
  })
})

describe("transcriptEvent", () => {
  test("has a client's own words handled as a stream's are: words in progress told of, finished lines stored, echoes marked", () => {
    const bench = started({ source: "transcript" })

    say(bench, { type: "partial", channel: "system", text: "The rollout", startMs: 200, endMs: 600 })
    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 200, endMs: 1_200 })
    say(bench, { type: "turnEnd", channel: "system", atMs: 1_200 })
    say(bench, { type: "final", channel: "microphone", text: "the rollout starts on Monday", startMs: 250, endMs: 1_300 })
    say(bench, { type: "final", channel: "microphone", text: "We ship the okapi census on Friday.", startMs: 1_400.4, endMs: 1_899.6 })
    say(bench, { type: "final", channel: "system", text: " ", startMs: 2_000, endMs: 2_100 })
    bench.clock.advance(ECHO_HOLD_MS)

    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 200, endMs: 1_200, text: "The rollout starts on Monday.", echo: false },
      { seq: 2, channel: "microphone", startMs: 250, endMs: 1_300, text: "the rollout starts on Monday", echo: true },
      { seq: 3, channel: "microphone", startMs: 1_400, endMs: 1_900, text: "We ship the okapi census on Friday.", echo: false }
    ])
    expect(transcriptEvents(bench).map(({ seq, final }) => [seq, final])).toEqual([
      [null, false],
      [1, true],
      [2, true],
      [3, true]
    ])
    expect(bench.handed.map((line) => [line.seq, line.words])).toEqual([
      [1, null],
      [3, null]
    ])
    expect(bench.providerAsked).toBe(0)
    // No audio was heard, so there is no arrival to time a line from.
    expect(logged(bench, "line_timing")).toEqual([])
  })

  test("of a finished line that the database refuses fails, and the same event sent again is taken: nothing had marked it as heard", async () => {
    const bench = started({ source: "transcript" })
    const line = { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 100, endMs: 900 } as const
    bench.db.exec("CREATE TRIGGER refuse_line BEFORE INSERT ON meeting_segment BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    const failure = thrownBy(() => say(bench, line))
    bench.db.exec("DROP TRIGGER refuse_line")
    say(bench, line)
    say(bench, line)
    const result = await bench.session.finish()

    expect(failure).toBeInstanceOf(Error)
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 100, endMs: 900 }])
    expect(result).toEqual({ meetingId: bench.meetingId, lines: 1 })
    // Only the third time was the line a repeat: of the one the second had stored.
    expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 1, repeats: 1 } }])
  })

  test("is refused from a connection that did not start the session, and by a session that takes audio", () => {
    const transcript = started({ source: "transcript" })
    const audio = started()
    const line = { type: "final", channel: "system", text: "The heron budget is approved.", startMs: 0, endMs: 900 } as const

    const foreign = thrownBy(() => say(transcript, line, OTHER_CONNECTION))
    const unfit = thrownBy(() => say(audio, line))

    expect(isRpcError(foreign, "conflict")).toBe(true)
    expect(isRpcError(unfit, "conflict")).toBe(true)
    expect(stored(transcript, transcript.meetingId)).toEqual([])
    expect(stored(audio, audio.meetingId)).toEqual([])
  })
})

describe("where the meeting in session was said to", () => {
  test("is where the newest words heard end: of a line that is stored, of a microphone line the echo filter still holds and of words in progress", () => {
    const bench = started({ source: "transcript" })
    const saidTo = [bench.session.saidTo(bench.meetingId)]

    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 200, endMs: 1_200 })
    saidTo.push(bench.session.saidTo(bench.meetingId))
    say(bench, { type: "final", channel: "microphone", text: "We ship the okapi census on Friday.", startMs: 299_000, endMs: 300_000 })
    saidTo.push(bench.session.saidTo(bench.meetingId))
    const held = stored(bench, bench.meetingId)
    say(bench, { type: "partial", channel: "system", text: "The heron budget", startMs: 400_000, endMs: 400_700.4 })
    saidTo.push(bench.session.saidTo(bench.meetingId))

    expect(saidTo).toEqual([0, 1_200, 300_000, 400_700])
    // The microphone's line had moved the clock while it was no row yet.
    expect(held.map((line) => line.endMs)).toEqual([1_200])
  })

  test("counts what a stream says in progress, by the meeting's own times", () => {
    const bench = listening()

    bench.provider.stream(1).partial("We ship the okapi", 200, 600)

    expect(bench.session.saidTo(bench.meetingId)).toBe(600)
    expect(stored(bench, bench.meetingId)).toEqual([])
  })

  test("never goes back: a line that ended before the newest words heard leaves it where it stands, and so does the line's being stored", () => {
    const bench = started({ source: "transcript" })
    say(bench, { type: "final", channel: "system", text: "The heron budget is approved.", startMs: 8_000, endMs: 9_000 })

    say(bench, { type: "final", channel: "microphone", text: "We ship the okapi census on Friday.", startMs: 4_000, endMs: 5_000 })
    const waiting = bench.session.saidTo(bench.meetingId)
    bench.clock.advance(ECHO_HOLD_MS)

    expect([waiting, bench.session.saidTo(bench.meetingId)]).toEqual([9_000, 9_000])
    expect(stored(bench, bench.meetingId).map((line) => line.endMs)).toEqual([9_000, 5_000])
  })

  test("is not moved by what the session takes nothing of: a line without words, and one timed beyond what a number holds exactly", () => {
    const bench = started({ source: "transcript" })
    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 200, endMs: 1_200 })

    say(bench, { type: "partial", channel: "system", text: " ", startMs: 50_000, endMs: 60_000 })
    const refusal = thrownBy(() =>
      say(bench, { type: "partial", channel: "microphone", text: "We ship", startMs: 100, endMs: Number.MAX_SAFE_INTEGER + 1 })
    )

    expect(isRpcError(refusal, "invalid_params")).toBe(true)
    expect(bench.session.saidTo(bench.meetingId)).toBe(1_200)
  })

  test("is known of no meeting but the one in session: not before a start, not of another meeting, and not once the session is over", async () => {
    const bench = started({ source: "transcript" })
    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 200, endMs: 1_200 })
    const idle = sessionOn(bench).saidTo(bench.meetingId)
    const live = [bench.session.saidTo(bench.meetingId), bench.session.saidTo("meeting-nowhere")]

    await bench.session.finish()

    expect([idle, ...live]).toEqual([undefined, 1_200, undefined])
    expect(bench.session.saidTo(bench.meetingId)).toBeUndefined()
  })
})

describe("the log of a session", () => {
  /** The words of five letters or more in what was said: any shorter would match the log's own words by accident. */
  function wordsIn(texts: Iterable<string>): string[] {
    return [...new Set([...texts].flatMap((text) => text.toLowerCase().split(/[^a-z]+/)).filter((word) => word.length >= 5))]
  }

  test("holds none of the words spoken, nor the title, whatever the session went through", async () => {
    const bench = listening()
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]
    bench.onLineStored = (line) => {
      if (line.seq === 1) throw new Error(`could not take the line that says ${line.text}`)
    }
    bench.onEmit = (event) => {
      if (event.type === "transcript" && event.seq === 2) throw new Error(`could not tell of the line that says ${event.text}`)
    }

    system.partial("The rollout starts", 200, 800)
    system.final("The rollout starts on Monday.", 200, 1_200, [{ text: "rollout", startMs: 300, endMs: 700 }])
    microphone.partial("the rollout starts", 250, 900)
    microphone.final("the rollout starts on Monday", 250, 1_300)
    microphone.final("We ship the okapi census on Friday.", 1_400, 1_900)
    bench.clock.advance(ECHO_HOLD_MS)
    hear(bench, "system", 4_000, 9_000)
    system.fail("unavailable", 1006)
    bench.clock.advance(reconnectDelayMs(1))
    bench.provider.stream(2).final("The heron budget is approved.", 1_000, 1_900)
    bench.provider.stream(2).final("The heron budget is approved.", 1_000, 1_900)
    bench.session.pause()
    hear(bench, "system", 9_000, 9_500)
    bench.session.resume()
    hear(bench, "system", 9_500, 10_000)
    bench.provider.last().final("Nobody has counted the billing herons since the deadline.", 100, 400)
    bench.provider.last().fail("auth", 4001)
    bench.session.resume()
    await bench.session.finish()

    const said = [...bench.spoken]
    expect(said).toHaveLength(7)
    expect(stored(bench, bench.meetingId)).toHaveLength(5)
    expect(new Set(bench.logger.records.map((record) => record.event))).toEqual(
      new Set([
        "started",
        "line_timing",
        "line_handler_failed",
        "emit_failed",
        "audio_gap",
        "stream_failed",
        "paused",
        "frames_dropped",
        "resumed",
        "ended"
      ])
    )
    expect(notices(bench)).toEqual(["audio_gap:system", "stt_reconnecting:system", "stt_recovered:system", "stt_auth:system"])
    expect(() => bench.logger.assertNoContent([...said, ...wordsIn(said), TITLE, ...wordsIn([TITLE])])).not.toThrow()
  })
})
