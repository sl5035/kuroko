import { describe, expect, onTestFinished, test } from "vitest"
import { KEYTERM_REFRESH_MS, MAX_KEYTERM_REFUSALS, reconnectDelayMs, type StartRequest } from "../../src/live/session"
import type { SttProviderName } from "../../src/live/stt/types"
import { KurokoError } from "../../src/platform/errors"
import type { LogFields, LogLevel } from "../../src/platform/logger"
import type { ScriptedSttOptions } from "../../src/testing/index"
import { hear, logged, MINUTE, say, started, stateOf, type Bench } from "./support"

// Made-up names for a stream to listen for. The log may say how many a stream was given, and never which.
const NAMES = ["Priya Raman", "Tomas Lindqvist"]
// One term, the fewest a stream that holds key terms can hold: what holding them changes for a stream is tested with it.
const OTHERS = ["Tallybrook"]

/** A started session, at Deepgram unless the test names another provider, whose log is checked for the terms once the test ends. */
function session(rest: Partial<StartRequest> = {}, stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
  const bench = started(rest, { name: "deepgram", ...stt })
  onTestFinished(() => bench.logger.assertNoContent([...NAMES, ...OTHERS]))
  return bench
}

/** A session whose system channel has a stream, opened when the clock stood at 0 and given these terms. */
function listening(terms: readonly string[], stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
  const bench = session({}, stt)
  bench.keyterms = () => [...terms]
  hear(bench, "system", 0, 100)
  return bench
}

/** Answers the session with these terms from now on, and returns the moments it asks, on the monotonic clock, as they come. */
function answering(bench: Bench, terms: readonly string[]): number[] {
  const asked: number[] = []
  bench.keyterms = () => {
    asked.push(bench.clock.monotonic())
    return [...terms]
  }
  return asked
}

/** What each `keyterms_given` line holds, in order. */
function given(bench: Bench): LogFields[] {
  return logged(bench, "keyterms_given").map((record) => record.fields)
}

/** As much of a stream's row as these tests read. */
interface Row {
  channel: string
  keyterms: number
  audio_ms: number
  cost_usd: number | null
  closed: number
}

/** The rows of the streams opened on a bench, in the order they were opened. */
function rows(bench: Bench): Row[] {
  return bench.db.all<Row>("SELECT channel, keyterms, audio_ms, cost_usd, closed FROM stt_usage ORDER BY rowid")
}

/** The key terms each stream holds now, in the order the streams were opened. */
function held(bench: Bench): (readonly string[])[] {
  return bench.provider.streams.map((stream) => stream.keyterms)
}

/** Has the newest stream end as one its provider refused, and the stream in its place open after the wait for so many failures. */
function refuse(bench: Bench, failures: number): void {
  // AssemblyAI's code for a message it would not take, which its client reads as a refusal of what the stream was sent.
  bench.provider.last().fail("bad_request", 3006)
  bench.clock.advance(reconnectDelayMs(failures))
}

describe("the key terms of a session's streams", () => {
  test.each(["assemblyai", "deepgram"] as const)(
    "are asked for by the provider's name, %s, and given to a stream as it is opened, on each channel",
    (name) => {
      const bench = session({}, { name })
      const askedFor: SttProviderName[] = []
      bench.keyterms = (provider) => {
        askedFor.push(provider)
        return [...OTHERS]
      }
      hear(bench, "system", 0, 40)
      hear(bench, "microphone", 0, 40)

      expect(askedFor).toEqual([name, name])
      expect(bench.provider.streams.map((stream) => stream.keyterms)).toEqual([OTHERS, OTHERS])
      expect(rows(bench)).toMatchObject([
        { channel: "system", keyterms: 1 },
        { channel: "microphone", keyterms: 1 }
      ])
      // How many terms and never which: a key term is a name.
      expect(logged(bench, "keyterms_given").map(({ level, fields }): [LogLevel, LogFields] => [level, fields])).toEqual([
        ["info", { meetingId: bench.meetingId, channel: "system", terms: 1 }],
        ["info", { meetingId: bench.meetingId, channel: "microphone", terms: 1 }]
      ])
    }
  )

  test("are read again at the end of a turn 60,000 ms after the stream was opened and not a millisecond sooner, and replaced when they are others", () => {
    const bench = listening(NAMES)
    const stream = bench.provider.stream(0)
    const asked = answering(bench, OTHERS)

    bench.clock.advance(59_999)
    stream.turnEnd(40)
    const early = { asked: asked.length, terms: stream.keyterms }
    bench.clock.advance(1)
    stream.turnEnd(80)

    expect(KEYTERM_REFRESH_MS).toBe(60_000)
    expect(early).toEqual({ asked: 0, terms: NAMES })
    expect(asked).toEqual([60_000])
    expect(stream.keyterms).toEqual(OTHERS)
    expect(given(bench)).toEqual([
      { meetingId: bench.meetingId, channel: "system", terms: 2 },
      { meetingId: bench.meetingId, channel: "system", terms: 1 }
    ])
  })

  test("are asked for once in 60,000 ms for a stream, however many turns end", () => {
    const bench = listening(NAMES)
    const stream = bench.provider.stream(0)
    const asked = answering(bench, NAMES)

    bench.clock.advance(60_000)
    stream.turnEnd(40)
    stream.turnEnd(60)
    bench.clock.advance(59_999)
    stream.turnEnd(80)
    bench.clock.advance(1)
    stream.turnEnd(90)

    expect(asked).toEqual([60_000, 120_000])
    // The list never changed, so the stream was given it once: as it was opened.
    expect(given(bench)).toHaveLength(1)
  })

  test("given to a stream that was opened with none mark its row for good, and price the whole stream with them", () => {
    const bench = listening([])
    const stream = bench.provider.stream(0)
    const atFirst = rows(bench)
    hear(bench, "system", 100, 45_000)
    answering(bench, OTHERS)
    bench.clock.advance(60_000)
    stream.turnEnd(40)
    answering(bench, [])
    bench.clock.advance(60_000)
    stream.turnEnd(60)
    bench.session.discard()

    expect(atFirst).toMatchObject([{ keyterms: 0 }])
    expect(stream.keyterms).toEqual([])
    // 45 s of audio at Deepgram's $0.288 an hour, and $0.078 an hour more for the key terms: 0.366 * 45 / 3600.
    expect(rows(bench)).toEqual([{ channel: "system", keyterms: 1, audio_ms: 45_000, cost_usd: expect.closeTo(0.004575, 12), closed: 1 }])
    expect(given(bench).map((fields) => fields.terms)).toEqual([1, 0])
  })

  test("that cannot be read leave the stream as it is, opened with none and open, and are read again 60,000 ms after a failed read and not sooner", () => {
    const bench = session()
    let asked = 0
    bench.keyterms = () => {
      asked += 1
      throw new KurokoError("made-up failure to read the terms")
    }
    hear(bench, "system", 0, 100)
    const stream = bench.provider.stream(0)
    bench.clock.advance(60_000)
    stream.turnEnd(40)
    bench.clock.advance(59_999)
    stream.turnEnd(60)
    const early = asked
    bench.clock.advance(1)
    stream.turnEnd(80)

    expect([stream.state, stream.keyterms]).toEqual(["open", []])
    expect(rows(bench)).toMatchObject([{ keyterms: 0 }])
    expect([early, asked]).toEqual([2, 3])
    const failed = { meetingId: bench.meetingId, error: "KurokoError", message: "made-up failure to read the terms" }
    expect(logged(bench, "keyterms_failed").map(({ level, fields }): [LogLevel, LogFields] => [level, fields])).toEqual([
      ["error", failed],
      ["error", failed],
      ["error", failed]
    ])
    expect(given(bench)).toEqual([])
  })

  test("that cannot be read at a turn's end leave a stream the terms it has", () => {
    const bench = listening(NAMES)
    const stream = bench.provider.stream(0)
    bench.keyterms = () => {
      throw new KurokoError("made-up failure to read the terms")
    }
    bench.clock.advance(60_000)
    stream.turnEnd(40)

    expect(stream.keyterms).toEqual(NAMES)
    expect(logged(bench, "keyterms_failed")).toHaveLength(1)
    expect(given(bench)).toHaveLength(1)
  })

  test("are read afresh for a stream opened in place of one that failed, as they stand when it is opened", () => {
    const bench = listening(NAMES)
    bench.provider.stream(0).fail("unavailable", 1006)
    answering(bench, OTHERS)
    bench.clock.advance(reconnectDelayMs(1))

    expect(bench.provider.streams.map((stream) => stream.keyterms)).toEqual([NAMES, OTHERS])
  })

  test("are asked for again of a stream opened in place of one that failed by the time since its own opening", () => {
    const bench = listening(NAMES)
    bench.clock.advance(5 * MINUTE)
    bench.provider.stream(0).fail("unavailable", 1006)
    bench.clock.advance(reconnectDelayMs(1))
    const reopened = bench.provider.stream(1)
    const asked = answering(bench, OTHERS)

    bench.clock.advance(59_999)
    reopened.turnEnd(40)
    const early = asked.length
    bench.clock.advance(1)
    reopened.turnEnd(60)

    expect([early, asked.length]).toEqual([0, 1])
    expect(reopened.keyterms).toEqual(OTHERS)
  })

  test("are asked for again by each channel's own count: a stream opened later is asked about later", () => {
    const bench = listening(NAMES)
    bench.clock.advance(30_000)
    hear(bench, "microphone", 0, 100)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]
    const asked = answering(bench, NAMES)

    bench.clock.advance(30_000)
    microphone.turnEnd(40)
    const microphoneAtSixty = asked.length
    system.turnEnd(40)
    bench.clock.advance(30_000)
    microphone.turnEnd(60)

    expect(microphoneAtSixty).toBe(0)
    expect(asked).toEqual([60_000, 90_000])
  })

  test("take the same terms in another order for another list, and never give a stream the list it has", () => {
    const bench = listening(NAMES)
    const stream = bench.provider.stream(0)
    answering(bench, [...NAMES].reverse())

    bench.clock.advance(60_000)
    stream.turnEnd(40)
    bench.clock.advance(60_000)
    stream.turnEnd(60)

    expect(stream.keyterms).toEqual(["Tomas Lindqvist", "Priya Raman"])
    expect(given(bench).map((fields) => fields.terms)).toEqual([2, 2])
  })

  test("are given as they then stand to a stream that replaces one at its provider's limit, and asked for once at that turn's end", () => {
    const bench = listening(NAMES, { maxStreamMs: 20 * MINUTE })
    const asked = answering(bench, OTHERS)

    bench.clock.advance(15 * MINUTE)
    bench.provider.stream(0).turnEnd(80)

    expect(asked).toEqual([15 * MINUTE])
    expect(bench.provider.streams.map((stream) => stream.keyterms)).toEqual([NAMES, OTHERS])
  })

  test("are asked for no more for a stream that was asked to finish", () => {
    const bench = listening(NAMES, { holdFinish: true })
    const old = bench.provider.stream(0)
    bench.session.pause()
    const asked = answering(bench, OTHERS)

    bench.clock.advance(60_000)
    old.turnEnd(40)

    expect(old.state).toBe("finished")
    expect([asked, old.keyterms]).toEqual([[], NAMES])
  })

  test("are not asked for at a turn's end of a stream that another has taken the place of", () => {
    // The old stream is slow to say its last words, and so is still heard from after it was replaced.
    const bench = listening(NAMES, { maxStreamMs: 20 * MINUTE, holdFinish: true })
    const old = bench.provider.stream(0)
    const asked = answering(bench, NAMES)

    bench.clock.advance(15 * MINUTE)
    old.turnEnd(80)
    const atTheChange = [...asked]
    bench.clock.advance(60_000)
    old.turnEnd(90)

    expect(old.state).toBe("finished")
    expect(bench.provider.streams).toHaveLength(2)
    expect([atTheChange, asked]).toEqual([[15 * MINUTE], [15 * MINUTE]])
  })

  test("are given as they then stand to the streams opened after a resume", () => {
    const bench = listening(NAMES)
    bench.session.pause()
    answering(bench, OTHERS)
    bench.session.resume()
    hear(bench, "system", 200, 300)
    hear(bench, "microphone", 200, 300)

    expect(bench.provider.streams.map((stream) => stream.keyterms)).toEqual([NAMES, OTHERS, OTHERS])
  })

  test("are never asked for by a session that takes a client's own words", () => {
    const bench = session({ source: "transcript" })
    const asked = answering(bench, NAMES)

    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 0, endMs: 900 })
    say(bench, { type: "turnEnd", channel: "system", atMs: 900 })
    bench.clock.advance(60_000)
    say(bench, { type: "turnEnd", channel: "system", atMs: 1_000 })

    expect(asked).toEqual([])
    expect(bench.provider.streams).toEqual([])
  })

  test("set no timer: a session whose streams are given terms, and given others, has as many pending as one whose streams are given none", () => {
    const without = listening([])
    const withTerms = listening(NAMES)
    const atTheOpening = [without.clock.pendingTimers, withTerms.clock.pendingTimers]
    answering(withTerms, OTHERS)
    for (const bench of [without, withTerms]) {
      bench.clock.advance(60_000)
      bench.provider.stream(0).turnEnd(40)
    }

    expect(atTheOpening[1]).toBe(atTheOpening[0])
    expect(withTerms.clock.pendingTimers).toBe(without.clock.pendingTimers)
    expect(withTerms.provider.stream(0).keyterms).toEqual(OTHERS)
  })

  test("log nothing of key terms while none are given", () => {
    const bench = listening([])
    bench.clock.advance(60_000)
    bench.provider.stream(0).turnEnd(40)
    hear(bench, "microphone", 0, 100)

    expect(bench.logger.records.filter((record) => record.event.startsWith("keyterms_"))).toEqual([])
    expect(rows(bench)).toMatchObject([{ keyterms: 0 }, { keyterms: 0 }])
  })
})

describe("a channel whose provider refuses the streams that hold key terms", () => {
  test("goes on without them from the second refusal in a row, is asked for them no more, and gets none back by a resume", () => {
    const bench = listening(NAMES, { name: "assemblyai" })
    const asked = answering(bench, NAMES)
    refuse(bench, 1)
    refuse(bench, 2)
    const afterTwo = stateOf(bench)
    bench.clock.advance(60_000)
    bench.provider.stream(2).turnEnd(40)
    bench.session.pause()
    bench.session.resume()
    hear(bench, "system", 200, 300)

    expect(MAX_KEYTERM_REFUSALS).toBe(2)
    expect(held(bench)).toEqual([NAMES, NAMES, [], []])
    // Once after the first stream: for the one opened in its place.
    expect(asked).toEqual([reconnectDelayMs(1)])
    expect(afterTwo).toBe("live")
    expect(logged(bench, "keyterms_dropped").map(({ level, fields }): [LogLevel, LogFields] => [level, fields])).toEqual([
      ["warn", { meetingId: bench.meetingId, channel: "system" }]
    ])
    expect(rows(bench)).toMatchObject([{ keyterms: 1 }, { keyterms: 1 }, { keyterms: 0 }, { keyterms: 0 }])
  })

  test("keeps them through a second refusal when a stream that held them ended a turn between the two", () => {
    const bench = listening(OTHERS, { name: "assemblyai" })
    refuse(bench, 1)
    bench.provider.stream(1).turnEnd(40)
    refuse(bench, 2)

    expect(held(bench)).toEqual([OTHERS, OTHERS, OTHERS])
    expect(logged(bench, "keyterms_dropped")).toEqual([])
  })

  test("keeps them through a second refusal when the stream between the two ended a turn at its provider's limit and was replaced", () => {
    const bench = listening(NAMES, { name: "assemblyai", maxStreamMs: 20 * MINUTE })
    refuse(bench, 1)
    bench.clock.advance(15 * MINUTE)
    bench.provider.stream(1).turnEnd(40)
    // Fifteen minutes on, the second refusal is the channel's first failure in the last minute.
    refuse(bench, 1)

    // The first, the one opened in its place, the one that replaced that at its limit, and the one opened in place of that.
    expect(held(bench)).toEqual([NAMES, NAMES, NAMES, NAMES])
    expect(logged(bench, "keyterms_dropped")).toEqual([])
  })

  test("goes on counting through words heard between two refusals: a turn's end sets the count back, and a word does not", () => {
    const bench = listening(NAMES, { name: "assemblyai" })
    refuse(bench, 1)
    // The stream opened in place of the first is sent its audio again, and a word of it can come back before the refusal does.
    bench.provider.stream(1).final("Thanks everyone.", 0, 40)
    refuse(bench, 2)

    expect(held(bench)).toEqual([NAMES, NAMES, []])
    expect(logged(bench, "keyterms_dropped")).toHaveLength(1)
  })

  test.each(["unavailable", "rate_limited"] as const)("keeps them through failures that are no refusal, four in a row: %s", (failure) => {
    const bench = listening(NAMES)
    for (const failures of [1, 2, 3, 4]) {
      bench.provider.last().fail(failure)
      bench.clock.advance(reconnectDelayMs(failures))
    }

    expect(held(bench)).toEqual([NAMES, NAMES, NAMES, NAMES, NAMES])
    expect(logged(bench, "keyterms_dropped")).toEqual([])
  })

  test("does not count the refusal of a stream that held none", () => {
    const bench = listening([], { name: "assemblyai" })
    refuse(bench, 1)
    answering(bench, NAMES)
    refuse(bench, 2)
    refuse(bench, 3)

    expect(held(bench)).toEqual([[], [], NAMES, NAMES])
    expect(logged(bench, "keyterms_dropped")).toEqual([])
  })

  test("does not count a stream that could not be opened, nor log it as given the terms: its provider was never sent them", () => {
    const bench = session({}, { name: "assemblyai" })
    answering(bench, NAMES)
    bench.provider.refuseWith(new KurokoError("made-up failure to open a stream"))
    hear(bench, "system", 0, 100)
    bench.clock.advance(reconnectDelayMs(1))
    bench.provider.refuseWith(null)
    bench.clock.advance(reconnectDelayMs(2))

    expect(logged(bench, "stream_not_opened")).toHaveLength(2)
    expect(held(bench)).toEqual([NAMES])
    expect(logged(bench, "keyterms_dropped")).toEqual([])
    expect(given(bench)).toEqual([{ meetingId: bench.meetingId, channel: "system", terms: 2 }])
  })

  test("counts a stream that is refused after its terms were replaced, and the one opened with the new terms after it", () => {
    const bench = listening(NAMES, { name: "assemblyai" })
    answering(bench, OTHERS)
    bench.clock.advance(60_000)
    bench.provider.stream(0).turnEnd(40)
    refuse(bench, 1)
    refuse(bench, 2)

    expect(held(bench)).toEqual([OTHERS, OTHERS, []])
    expect(logged(bench, "keyterms_dropped")).toHaveLength(1)
  })

  test.each([
    { refused: "system", refusedStream: 0, otherStream: 1 },
    { refused: "microphone", refusedStream: 1, otherStream: 0 }
  ] as const)(
    "is counted by itself: the $refused channel goes on without them after its own two refusals, and the other keeps them",
    ({ refused, refusedStream, otherStream }) => {
      const bench = listening(NAMES, { name: "assemblyai" })
      hear(bench, "microphone", 0, 100)
      // The refused channel's first stream, the one opened in its place, and then the other channel's.
      for (const [stream, failures] of [
        [refusedStream, 1],
        [2, 2],
        [otherStream, 1]
      ] as const) {
        bench.provider.stream(stream).fail("bad_request", 3006)
        bench.clock.advance(reconnectDelayMs(failures))
      }

      // In the order they were opened: system, microphone, the refused channel's two, and the other channel's.
      expect(held(bench)).toEqual([NAMES, NAMES, NAMES, [], NAMES])
      expect(logged(bench, "keyterms_dropped").map((record) => record.fields.channel)).toEqual([refused])
    }
  )
})
