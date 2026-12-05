import { AUDIO_CHANNEL_SYSTEM } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { MAX_STREAM_FAILURES, reconnectDelayMs, REPLAY_MS } from "../../src/live/session"
import type { ScriptedSttOptions } from "../../src/testing/index"
import {
  framesSent,
  hear,
  logged,
  MINUTE,
  notices,
  openBench,
  OTHER_CONNECTION,
  request,
  SECOND,
  sentMs,
  started,
  stateOf,
  states,
  statusOf,
  stored,
  thrownBy,
  timed,
  transcriptEvents,
  type Bench
} from "./support"

/** The stored lines of the bench's meeting. */
function times(bench: Bench & { meetingId: string }): ReturnType<typeof stored> {
  return stored(bench, bench.meetingId)
}

/** Fails the newest stream so many times, waiting out the delay after each failure so that the stream is reopened. */
function failAndReopen(bench: Bench, times: number): void {
  for (let failure = 1; failure <= times; failure++) {
    bench.provider.last().fail("unavailable", 1006)
    bench.clock.advance(reconnectDelayMs(failure))
  }
}

describe("audio", () => {
  test("opens a channel's stream when the channel's first frame arrives, and sends each channel's frames to its own stream", () => {
    const bench = started()
    const before = bench.provider.streams.length

    hear(bench, "system", 0, 60)
    const afterOneChannel = bench.provider.streams.length
    hear(bench, "microphone", 0, 40)
    hear(bench, "system", 60, 100)

    expect([before, afterOneChannel, bench.provider.streams.length]).toEqual([0, 1, 2])
    expect(framesSent(bench.provider.stream(0))).toEqual([0, 20, 40, 60, 80])
    expect(framesSent(bench.provider.stream(1))).toEqual([0, 20])
    expect(sentMs(bench.provider.stream(0))).toBe(100)
    expect(bench.provider.stream(0).keyterms).toEqual([])
  })

  test("is taken only from the connection that started the session: frames from another are counted and dropped", () => {
    const bench = started()

    hear(bench, "system", 0, 100, { connectionId: OTHER_CONNECTION })
    hear(bench, "microphone", 0, 60, { connectionId: OTHER_CONNECTION })
    const streamsOpened = bench.provider.streams.length
    bench.session.pause()

    expect(streamsOpened).toBe(0)
    expect(logged(bench, "frames_dropped")).toMatchObject([{ fields: { foreign: 8, paused: 0, stray: 0 } }])
  })

  test("is dropped and counted by a session that takes transcript events, and when no session runs", () => {
    const bench = openBench()

    hear(bench, "system", 0, 60)
    bench.session.start(request({ source: "transcript" }))
    hear(bench, "system", 60, 100)
    bench.session.stop()

    expect(bench.provider.streams).toEqual([])
    expect(logged(bench, "frames_dropped").map((record) => record.fields)).toEqual([
      { stray: 3, paused: 0, foreign: 0 },
      { stray: 0, paused: 0, foreign: 2 }
    ])
  })

  test("that holds no samples is no audio: it opens no stream and breaks no run of frames", () => {
    const bench = started()

    bench.session.audio(request().connectionId, { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 99_999, samples: new Int16Array(0) })
    const streamsOpened = bench.provider.streams.length
    hear(bench, "system", 0, 40)
    bench.session.audio(request().connectionId, { channel: AUDIO_CHANNEL_SYSTEM, firstSample: 99_999, samples: new Int16Array(0) })
    hear(bench, "system", 40, 80)

    expect(streamsOpened).toBe(0)
    expect(framesSent(bench.provider.stream(0))).toEqual([0, 20, 40, 60])
    expect(notices(bench)).toEqual([])
  })
})

describe("the sample clock", () => {
  test("times a line by the samples its stream was sent, wherever the capture's count began", () => {
    const bench = started()

    hear(bench, "system", 0, 2_000, { firstSample: 480_000 })
    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 900, [
      { text: "The", startMs: 200, endMs: 300 },
      { text: "rollout", startMs: 320, endMs: 900 }
    ])

    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 200, endMs: 900, text: "The rollout starts on Monday.", echo: false }
    ])
    expect(bench.handed[0]?.words).toEqual([
      { text: "The", startMs: 200, endMs: 300 },
      { text: "rollout", startMs: 320, endMs: 900 }
    ])
  })

  test("keeps the two channels aligned: a stream that began later places its lines by where its first frame lay", () => {
    const bench = started()

    hear(bench, "microphone", 0, 2_000, { firstSample: 480_000 })
    // The other side's audio begins half a second into the capture, so its stream's own clock starts there.
    hear(bench, "system", 500, 2_000, { firstSample: 480_000 })
    bench.provider.stream(1).final("The heron budget is approved.", 100, 600)
    bench.provider.stream(0).final("We ship the okapi census on Friday.", 700, 1_000)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, channel: "system", startMs: 600, endMs: 1_100 },
      { seq: 2, channel: "microphone", startMs: 700, endMs: 1_000 }
    ])
  })

  test("shows a gap: a frame that does not start where the last one ended is counted, logged with its size and told of", async () => {
    const bench = started()

    hear(bench, "system", 0, 1_000)
    hear(bench, "system", 3_000, 5_000)
    hear(bench, "microphone", 0, 1_000)
    await bench.session.finish()

    expect(notices(bench)).toEqual(["audio_gap:system"])
    expect(logged(bench, "audio_gap")).toMatchObject([{ fields: { meetingId: bench.meetingId, channel: "system", samples: 32_000 } }])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { gaps: 1 } }])
    // The stream was sent what there was: the audio on either side of the gap, and nothing made up to fill it.
    expect(sentMs(bench.provider.stream(0))).toBe(3_000)
  })

  test("keeps the times of later lines right across a gap, because they come from sample indexes and not from counted frames", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "system", 3_000, 5_000)
    const stream = bench.provider.stream(0)

    // On the stream's own clock the two seconds that are missing never passed.
    stream.final("The rollout starts on Monday.", 100, 900)
    stream.final("The heron budget is approved.", 1_200, 2_400)
    stream.final("The okapi census moved to Friday.", 2_500, 3_000)

    expect(times(bench)).toMatchObject([
      { startMs: 100, endMs: 900 },
      { startMs: 3_200, endMs: 4_400 },
      { startMs: 4_500, endMs: 5_000 }
    ])
  })

  test("ends a line that stops with the last audio before a gap there, and not where the audio after the gap begins", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "system", 61_000, 62_000)
    const stream = bench.provider.stream(0)

    // On the stream's own clock the minute that is missing never passed: 1,000 ms ends its first second and begins its next.
    stream.final("The rollout starts on Monday.", 200, 1_000, [
      { text: "The", startMs: 200, endMs: 650 },
      { text: "rollout", startMs: 700, endMs: 1_000 }
    ])
    stream.final("The heron budget is approved.", 1_000, 1_500, [{ text: "The", startMs: 1_000, endMs: 1_500 }])

    expect(times(bench)).toMatchObject([
      { seq: 1, startMs: 200, endMs: 1_000 },
      { seq: 2, startMs: 61_000, endMs: 61_500 }
    ])
    expect(bench.handed.map((line) => line.words)).toEqual([
      [
        { text: "The", startMs: 200, endMs: 650 },
        { text: "rollout", startMs: 700, endMs: 1_000 }
      ],
      [{ text: "The", startMs: 61_000, endMs: 61_500 }]
    ])
  })

  test("places the very start of a stream where its first frame lay, as the start of a line and as its end", () => {
    const bench = started()
    hear(bench, "microphone", 0, 1_000)
    hear(bench, "system", 500, 1_000)

    bench.provider.stream(1).partial("The", 0, 0)

    expect(transcriptEvents(bench)).toMatchObject([{ channel: "system", startMs: 500, endMs: 500 }])
  })

  test("that starts over carries on from where the meeting had been heard to, on both channels alike", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)

    // The capture began counting from zero again.
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).final("The heron budget is approved.", 1_100, 1_900)
    bench.provider.stream(1).final("We ship the okapi census on Friday.", 1_200, 1_800)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(times(bench)).toMatchObject([
      { channel: "system", startMs: 1_100, endMs: 1_900 },
      { channel: "microphone", startMs: 1_200, endMs: 1_800 }
    ])
    expect(logged(bench, "sample_clock_went_back")).toHaveLength(1)
    expect(notices(bench)).toEqual(["audio_gap:system", "audio_gap:microphone"])
  })
})

// A stream keeps the audio it is sent while its connection is made, five seconds of it at the most: what is older goes.
describe("a stream that let go of audio while its connection was made", () => {
  test("has left a gap in what is heard of the channel: it is counted, logged with its size and told of", async () => {
    const bench = started()
    hear(bench, "system", 0, 8_000)
    hear(bench, "microphone", 0, 8_000)

    bench.provider.stream(0).dropped(48_000)
    await bench.session.finish()

    expect(notices(bench)).toEqual(["audio_gap:system"])
    expect(logged(bench, "audio_dropped")).toEqual([
      {
        level: "warn",
        scope: "live",
        event: "audio_dropped",
        fields: { meetingId: bench.meetingId, channel: "system", samples: 48_000, reopened: false }
      }
    ])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { gaps: 1 } }])
    expect(stateOf(bench)).toBe("idle")
  })

  test("has its lines placed in the meeting as before: its own clock still counts from the first sample it was sent", () => {
    const bench = started()
    hear(bench, "system", 0, 8_000, { firstSample: 480_000 })
    bench.provider.stream(0).dropped(48_000)

    bench.provider.stream(0).final("The rollout starts on Monday.", 3_500, 4_500)

    expect(times(bench)).toMatchObject([{ seq: 1, startMs: 3_500, endMs: 4_500 }])
  })

  test("is told of also when the stream is one a pause has asked to finish", () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 8_000)
    bench.session.pause()

    bench.provider.stream(0).dropped(48_000)

    expect(notices(bench)).toEqual(["audio_gap:system"])
    expect(logged(bench, "audio_dropped")).toHaveLength(1)
  })

  test("in place of a stream that failed is logged with its size, and told of no further: the clients were told of the break", async () => {
    const bench = started()
    hear(bench, "system", 0, 8_000)
    bench.provider.stream(0).fail("unavailable", 1006)
    bench.clock.advance(reconnectDelayMs(1))
    hear(bench, "system", 8_000, 9_000)

    bench.provider.stream(1).dropped(16_000)
    await bench.session.finish()

    expect(notices(bench)).toEqual(["stt_reconnecting:system"])
    expect(logged(bench, "audio_dropped")).toMatchObject([
      { level: "warn", fields: { channel: "system", samples: 16_000, reopened: true } }
    ])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { gaps: 0 } }])
  })
})

describe("a stream that closes with an error while the session is live", () => {
  /** A session whose system stream stored one line, heard eight seconds of audio and then failed. */
  function broken(stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
    const bench = started({}, stt)
    hear(bench, "system", 0, 8_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 3_500, 4_500)
    bench.provider.stream(0).fail("unavailable", 1006)
    return bench
  }

  test("is replaced after a short wait on the clock, and meanwhile the channel's audio is kept and sent to no stream", () => {
    const bench = broken()

    hear(bench, "system", 8_000, 8_200)
    bench.clock.advance(reconnectDelayMs(1) - 1)
    const early = bench.provider.streams.length
    bench.clock.advance(1)

    expect(early).toBe(1)
    expect(bench.provider.streams).toHaveLength(2)
    expect(notices(bench)).toEqual(["stt_reconnecting:system"])
    expect(logged(bench, "stream_failed")).toMatchObject([
      { fields: { meetingId: bench.meetingId, channel: "system", failure: "unavailable", code: 1006, failures: 1 } }
    ])
    expect(stateOf(bench)).toBe("live")
  })

  test.each(["discard", "stop"] as const)(
    "is not replaced once a %s has ended the session: the audio kept for its stream goes nowhere",
    (input) => {
      const bench = broken()
      hear(bench, "system", 8_000, 8_200)

      bench.session[input]()
      bench.clock.advance(MINUTE)

      expect(bench.provider.streams).toHaveLength(1)
      expect(stateOf(bench)).toBe("idle")
    }
  )

  test("has the new stream sent the channel's last seconds again from memory, so words spoken across the break are not lost", () => {
    const bench = broken()
    hear(bench, "system", 8_000, 8_200)

    bench.clock.advance(reconnectDelayMs(1))
    const replayed = framesSent(bench.provider.stream(1))
    hear(bench, "system", 8_200, 8_300)

    expect(replayed).toHaveLength(REPLAY_MS / 20)
    expect([replayed[0], replayed.at(-1)]).toEqual([8_200 - REPLAY_MS, 8_180])
    expect(framesSent(bench.provider.stream(1)).slice(-5)).toEqual([8_200, 8_220, 8_240, 8_260, 8_280])
  })

  test("turns the new stream's own times into the meeting's by the first frame that stream was sent", () => {
    const bench = broken()
    hear(bench, "system", 8_000, 8_200)
    bench.clock.advance(reconnectDelayMs(1))
    hear(bench, "system", 8_200, 9_000)
    const stream = bench.provider.stream(1)

    // The new stream's clock starts at the oldest audio it was sent again: 3,200 ms into the meeting.
    stream.final("The heron budget is approved.", 1_500, 2_500)
    stream.final("The okapi census moved to Friday.", 5_100, 5_700)

    expect(times(bench).slice(1)).toMatchObject([
      { seq: 2, startMs: 4_700, endMs: 5_700 },
      { seq: 3, startMs: 8_300, endMs: 8_900 }
    ])
  })

  test("stores no line twice: what the new stream says of audio that ends by the channel's newest stored line is dropped", async () => {
    const bench = broken()
    hear(bench, "system", 8_000, 8_200)
    bench.clock.advance(reconnectDelayMs(1))
    const stream = bench.provider.stream(1)
    const eventsBefore = transcriptEvents(bench).length

    stream.partial("The rollout starts", 300, 1_000)
    stream.final("The rollout starts on Monday.", 300, 1_300)
    stream.final("The heron budget is approved.", 1_500, 2_500)
    await bench.session.finish()

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, startMs: 3_500, endMs: 4_500, text: "The rollout starts on Monday." },
      { seq: 2, startMs: 4_700, endMs: 5_700, text: "The heron budget is approved." }
    ])
    expect(
      transcriptEvents(bench)
        .slice(eventsBefore)
        .map((event) => event.seq)
    ).toEqual([2])
    expect(bench.handed.map((line) => line.seq)).toEqual([1, 2])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 2, repeats: 1 } }])
  })

  // No provider times the same audio alike twice: a second hearing moves the edges of a word by some tens of milliseconds.
  test.each([
    ["to the millisecond", 1_300],
    ["1 ms later", 1_301],
    ["20 ms later", 1_320],
    ["90 ms later", 1_390],
    ["20 ms sooner", 1_280]
  ])("stores no line twice when the new stream ends the line %s than the stream before it did", async (_label, endMs) => {
    const bench = broken()
    hear(bench, "system", 8_000, 8_200)
    bench.clock.advance(reconnectDelayMs(1))
    const stream = bench.provider.stream(1)

    // On the new stream's clock the stored line was said from 300 to 1,300 ms.
    stream.final("The rollout starts on Monday.", 300, endMs, timed("The rollout starts on Monday.", 300, endMs))
    await bench.session.finish()

    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 3_500, endMs: 4_500, text: "The rollout starts on Monday." }])
    expect(bench.handed.map((line) => line.seq)).toEqual([1])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 1, repeats: 1 } }])
  })

  test("stores only the new words of a line that the new stream begins inside the audio it heard again", () => {
    const bench = broken()
    hear(bench, "system", 8_000, 8_200)
    bench.clock.advance(reconnectDelayMs(1))
    const stream = bench.provider.stream(1)
    // The new stream cuts its lines elsewhere, and ends the last stored word 10 ms later than the stream before it did.
    const again = [
      { text: "starts", startMs: 850, endMs: 1_000 },
      { text: "on", startMs: 1_020, endMs: 1_100 },
      { text: "Monday", startMs: 1_120, endMs: 1_310 }
    ]
    const fresh = timed("and the heron budget is approved.", 1_400, 2_500)

    stream.partial("starts on Monday and the", 850, 1_767, [...again, ...fresh.slice(0, 2)])
    stream.final("starts on Monday and the heron budget is approved.", 850, 2_500, [...again, ...fresh])

    expect(stored(bench, bench.meetingId)).toEqual([
      { seq: 1, channel: "system", startMs: 3_500, endMs: 4_500, text: "The rollout starts on Monday.", echo: false },
      { seq: 2, channel: "system", startMs: 4_600, endMs: 5_700, text: "and the heron budget is approved.", echo: false }
    ])
    expect(bench.handed[1]?.words).toEqual(fresh.map((word) => ({ ...word, startMs: word.startMs + 3_200, endMs: word.endMs + 3_200 })))
    expect(transcriptEvents(bench).slice(1)).toMatchObject([
      { seq: null, text: "and the", startMs: 4_600, endMs: 4_967 },
      { seq: 2, text: "and the heron budget is approved.", startMs: 4_600, endMs: 5_700 }
    ])
    expect(logged(bench, "ended")).toEqual([])
  })

  test("keeps a line whole, as its provider wrote it, whose first word begins a moment before the line before it ended", () => {
    const bench = started()
    hear(bench, "system", 0, 3_000)
    const stream = bench.provider.stream(0)

    stream.final("The rollout starts on Monday.", 200, 1_200, timed("The rollout starts on Monday.", 200, 1_200))
    stream.final("The heron   budget: approved!", 1_170, 2_400, timed("The heron budget: approved!", 1_170, 2_400))

    expect(stored(bench, bench.meetingId)).toMatchObject([
      { seq: 1, startMs: 200, endMs: 1_200 },
      { seq: 2, startMs: 1_170, endMs: 2_400, text: "The heron   budget: approved!" }
    ])
  })

  test("says that the channel has recovered once the new stream is heard from, and not before", () => {
    const bench = broken()
    bench.clock.advance(reconnectDelayMs(1))
    const quiet = notices(bench)

    bench.provider.stream(1).partial("The heron", 4_000, 4_300)
    bench.provider.stream(1).final("The heron budget is approved.", 4_000, 4_900)

    expect(quiet).toEqual(["stt_reconnecting:system"])
    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_recovered:system"])
  })

  test("takes the last words of a stream that is being closed for no sign of recovery: the stream after it has to be heard from", () => {
    const bench = broken({ holdFinish: true })
    bench.clock.advance(reconnectDelayMs(1))

    bench.session.pause()
    bench.provider.stream(1).final("The heron budget is approved.", 1_500, 2_500)
    const whilePaused = notices(bench)
    bench.session.resume()
    hear(bench, "system", 9_000, 9_100)
    bench.provider.stream(2).final("The okapi census moved to Friday.", 20, 80)

    expect(whilePaused).toEqual(["stt_reconnecting:system"])
    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_recovered:system"])
    expect(stored(bench, bench.meetingId)).toHaveLength(3)
  })

  test("waits twice as long after each further failure of the channel", () => {
    const bench = broken()
    const opened: number[][] = []

    for (let failure = 1; failure < MAX_STREAM_FAILURES; failure++) {
      if (failure > 1) bench.provider.last().fail("unavailable")
      bench.clock.advance(reconnectDelayMs(failure) - 1)
      const early = bench.provider.streams.length
      bench.clock.advance(1)
      opened.push([reconnectDelayMs(failure), early, bench.provider.streams.length])
    }

    expect(opened).toEqual([
      [500, 1, 2],
      [1_000, 2, 3],
      [2_000, 3, 4],
      [4_000, 4, 5]
    ])
  })

  test("pauses the session with a notice at the channel's fifth failure within a minute, instead of trying for ever", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)

    failAndReopen(bench, MAX_STREAM_FAILURES - 1)
    const before = { state: stateOf(bench), streams: bench.provider.streams.length }
    bench.provider.last().fail("unavailable")
    bench.clock.advance(10 * MINUTE)

    expect(before).toEqual({ state: "live", streams: 6 })
    expect(notices(bench)).toEqual([
      "stt_reconnecting:microphone",
      "stt_reconnecting:microphone",
      "stt_reconnecting:microphone",
      "stt_reconnecting:microphone",
      "stt_failed:microphone"
    ])
    expect(states(bench).slice(2)).toEqual(["paused:stt_failed"])
    expect(statusOf(bench, bench.meetingId)).toBe("paused")
    expect(bench.provider.streams).toHaveLength(6)
    // The other channel's stream is asked to finish too: a provider bills for a stream while it is open.
    expect(bench.provider.stream(0).state).toBe("finished")
  })

  test("does not pause for failures that are spread over time: each is forgotten a minute after it happened", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)

    for (let failure = 0; failure < 3 * MAX_STREAM_FAILURES; failure++) {
      bench.provider.last().fail("unavailable")
      bench.clock.advance(20 * SECOND)
    }

    expect(stateOf(bench)).toBe("live")
    expect(bench.provider.streams).toHaveLength(3 * MAX_STREAM_FAILURES + 1)
    expect(logged(bench, "stream_failed").map((record) => record.fields.failures)).toEqual([1, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3])
  })

  test.each([
    ["is paused by a fifth failure 59,999 ms after the first, which is not forgotten yet", 59_999, "paused", 5],
    ["stays live at a fifth failure 60,000 ms after the first, which a minute has forgotten", 60_000, "live", 4]
  ] as const)("%s", (_title, sinceTheFirst, state, counted) => {
    const bench = started()
    hear(bench, "system", 0, 1_000)

    // The first failure comes with the clock at 0, and the three after it within eight seconds.
    failAndReopen(bench, MAX_STREAM_FAILURES - 1)
    bench.clock.advance(sinceTheFirst - bench.clock.monotonic())
    bench.provider.last().fail("unavailable")

    expect(stateOf(bench)).toBe(state)
    expect(logged(bench, "stream_failed").at(-1)).toMatchObject({ fields: { failures: counted } })
  })

  test("still counts a failure after the channel has worked in between: a success resets nothing, only time does", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)

    for (let failure = 1; failure < MAX_STREAM_FAILURES; failure++) {
      bench.provider.last().fail("unavailable")
      bench.clock.advance(reconnectDelayMs(failure))
      bench.provider.last().final(`Line ${failure} about the heron.`, 100 * failure, 100 * failure + 50)
    }
    bench.provider.last().fail("unavailable")

    expect(stored(bench, bench.meetingId)).toHaveLength(MAX_STREAM_FAILURES - 1)
    expect(notices(bench).filter((notice) => notice.startsWith("stt_recovered"))).toHaveLength(MAX_STREAM_FAILURES - 1)
    expect(notices(bench).at(-1)).toBe("stt_failed:system")
    expect(stateOf(bench)).toBe("paused")
  })

  test("counts each channel's failures on their own, so one channel's do not use up the other's tries", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    const [system, microphone] = [bench.provider.stream(0), bench.provider.stream(1)]

    system.fail("unavailable")
    microphone.fail("unavailable")
    for (let failure = 1; failure < MAX_STREAM_FAILURES - 1; failure++) {
      bench.clock.advance(reconnectDelayMs(failure))
      // Both channels' streams were reopened by now, the system's first.
      const [nextSystem, nextMicrophone] = bench.provider.streams.slice(-2)
      nextSystem?.fail("unavailable")
      nextMicrophone?.fail("unavailable")
    }

    expect(logged(bench, "stream_failed")).toHaveLength(2 * (MAX_STREAM_FAILURES - 1))
    expect(stateOf(bench)).toBe("live")
  })

  test("pauses the session at once when the provider refuses the key: trying again cannot help", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)

    bench.provider.stream(0).fail("auth", 4001)
    bench.clock.advance(10 * MINUTE)

    expect(notices(bench)).toEqual(["stt_auth:system"])
    expect(states(bench).slice(2)).toEqual(["paused:stt_auth"])
    expect(statusOf(bench, bench.meetingId)).toBe("paused")
    expect(bench.provider.streams).toHaveLength(1)
  })

  test("after such a pause, a resume asks for the provider again and audio opens a new stream at it", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).fail("auth", 4001)
    const askedBefore = bench.providerAsked

    bench.session.resume()
    hear(bench, "system", 5_000, 5_100)
    const beforeItIsHeardFrom = notices(bench)
    bench.provider.stream(1).final("The heron budget is approved.", 20, 80)

    expect(bench.providerAsked).toBe(askedBefore + 1)
    expect(framesSent(bench.provider.stream(1))).toEqual([5_000, 5_020, 5_040, 5_060, 5_080])
    expect(beforeItIsHeardFrom).toEqual(["stt_auth:system"])
    expect(notices(bench)).toEqual(["stt_auth:system", "stt_recovered:system"])
  })
})

describe("a provider that cannot open a stream", () => {
  // What a provider's client throws for a key or an address it cannot make a request of; Node's own such error has a code.
  const REFUSAL = Object.assign(new TypeError("no stream for the okapi census, key heron-5f2a9c"), { code: "ERR_INVALID_CHAR" })

  /** A session whose provider throws at every stream it is asked to open, until the test has it stop. */
  function deaf(): Bench & { meetingId: string } {
    const bench = started()
    bench.provider.refuseWith(REFUSAL)
    return bench
  }

  test("has failed as a stream that closes with an error has: no frame throws, the client is told, and a stream is opened after the wait", () => {
    const bench = deaf()

    const thrown = thrownBy(() => hear(bench, "system", 0, 200))
    const atOnce = { notices: notices(bench), failed: logged(bench, "stream_failed").map((record) => record.fields) }
    bench.provider.refuseWith(null)
    bench.clock.advance(reconnectDelayMs(1) - 1)
    const early = bench.provider.streams.length
    bench.clock.advance(1)

    expect(thrown).toBeUndefined()
    expect(atOnce.notices).toEqual(["stt_reconnecting:system"])
    expect(atOnce.failed).toEqual([{ meetingId: bench.meetingId, channel: "system", failure: "bad_request", code: undefined, failures: 1 }])
    expect(early).toBe(0)
    // The audio that arrived meanwhile was kept: the stream that could be opened is sent all of it.
    expect(framesSent(bench.provider.stream(0))).toEqual([0, 20, 40, 60, 80, 100, 120, 140, 160, 180])
    expect(stateOf(bench)).toBe("live")
  })

  test("pauses the session with a notice the fifth time within a minute, instead of leaving it live and deaf", () => {
    const bench = deaf()

    hear(bench, "system", 0, 100)
    for (let failure = 1; failure < MAX_STREAM_FAILURES; failure++) bench.clock.advance(reconnectDelayMs(failure))
    const thrownWhilePaused = thrownBy(() => hear(bench, "system", 100, 200))
    bench.clock.advance(10 * MINUTE)

    expect(notices(bench)).toEqual([
      "stt_reconnecting:system",
      "stt_reconnecting:system",
      "stt_reconnecting:system",
      "stt_reconnecting:system",
      "stt_failed:system"
    ])
    expect(states(bench).slice(2)).toEqual(["paused:stt_failed"])
    expect(statusOf(bench, bench.meetingId)).toBe("paused")
    expect(logged(bench, "stream_failed").map((record) => record.fields.failures)).toEqual([1, 2, 3, 4, 5])
    expect(logged(bench, "event_failed")).toEqual([])
    expect(thrownWhilePaused).toBeUndefined()
    expect(bench.provider.streams).toEqual([])
  })

  test("is counted on its own channel, while the other channel's stream goes on", () => {
    const bench = started()
    hear(bench, "microphone", 0, 100)
    bench.provider.refuseWith(REFUSAL)

    hear(bench, "system", 0, 100)
    bench.provider.refuseWith(null)
    hear(bench, "microphone", 100, 200)

    expect(notices(bench)).toEqual(["stt_reconnecting:system"])
    expect(framesSent(bench.provider.stream(0))).toEqual([0, 20, 40, 60, 80, 100, 120, 140, 160, 180])
  })

  test("leaves in the log what kind of error it was, and nothing the error said", () => {
    const bench = deaf()

    hear(bench, "system", 0, 60)

    expect(logged(bench, "stream_not_opened")).toEqual([
      {
        level: "warn",
        scope: "live",
        event: "stream_not_opened",
        fields: { meetingId: bench.meetingId, channel: "system", error: "TypeError", code: "ERR_INVALID_CHAR" }
      }
    ])
    expect(() => bench.logger.assertNoContent(["heron-5f2a9c", "no stream for"])).not.toThrow()
  })

  test("counts the same when it is a failed stream that cannot be opened again: the next try waits its turn, and no frame throws", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).fail("unavailable", 1006)
    bench.provider.refuseWith(REFUSAL)

    bench.clock.advance(reconnectDelayMs(1))
    const thrown = thrownBy(() => hear(bench, "system", 1_000, 1_200))
    bench.provider.refuseWith(null)
    bench.clock.advance(reconnectDelayMs(2) - 1)
    const early = bench.provider.streams.length
    bench.clock.advance(1)

    expect(thrown).toBeUndefined()
    expect(logged(bench, "stream_failed").map((record) => [record.fields.failure, record.fields.failures])).toEqual([
      ["unavailable", 1],
      ["bad_request", 2]
    ])
    expect(logged(bench, "event_failed")).toEqual([])
    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_reconnecting:system"])
    expect([early, bench.provider.streams.length]).toEqual([1, 2])
    expect(framesSent(bench.provider.stream(1))).toHaveLength(1_200 / 20)
  })

  test("in place of a stream that has reached its provider's time limit lets that stream say its last words, and is tried again after the wait", () => {
    const bench = started({}, { maxStreamMs: 20 * MINUTE })
    hear(bench, "system", 0, 100)
    const old = bench.provider.stream(0)
    bench.clock.advance(20 * MINUTE)
    bench.provider.refuseWith(REFUSAL)

    const thrown = thrownBy(() => hear(bench, "system", 100, 200))
    // Asked to finish at the first of those frames, the old stream says its last words before it closes.
    old.final("The rollout starts on Monday.", 20, 90)
    bench.provider.refuseWith(null)
    bench.clock.advance(reconnectDelayMs(1))

    expect(thrown).toBeUndefined()
    expect(old.state).toBe("finished")
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 20, endMs: 90 }])
    expect(notices(bench)).toEqual(["stt_reconnecting:system"])
    expect(bench.provider.streams).toHaveLength(2)
    // What the old stream heard is its own to say: the stream that could be opened is sent the audio from its limit on.
    expect(framesSent(bench.provider.stream(1))).toEqual([100, 120, 140, 160, 180])
    expect(logged(bench, "stream_replaced")).toEqual([])
  })
})

// A provider that ends a line with the speaker's turn has said nothing finished of a turn that is still going on.
describe("the words in progress of a stream that fails", () => {
  const SAID = [
    { text: "Then", startMs: 1_000, endMs: 1_500 },
    { text: "the", startMs: 1_600, endMs: 1_800 },
    { text: "read-only", startMs: 2_000, endMs: 3_000 },
    { text: "window", startMs: 3_100, endMs: 4_000 },
    { text: "starts", startMs: 4_200, endMs: 5_000 },
    { text: "at", startMs: 5_100, endMs: 5_300 },
    { text: "ten", startMs: 5_400, endMs: 6_000 },
    { text: "in", startMs: 6_200, endMs: 6_400 },
    { text: "the", startMs: 6_500, endMs: 6_700 },
    { text: "evening", startMs: 6_800, endMs: 7_800 },
    { text: "on", startMs: 8_000, endMs: 8_200 },
    { text: "the", startMs: 8_300, endMs: 8_500 },
    { text: "twenty-first", startMs: 8_600, endMs: 9_700 },
    { text: "and", startMs: 10_000, endMs: 10_300 },
    { text: "the", startMs: 10_400, endMs: 10_600 },
    { text: "backfill", startMs: 10_700, endMs: 12_000 },
    { text: "runs", startMs: 12_200, endMs: 13_500 }
  ]
  const TURN = SAID.map((word) => word.text).join(" ")
  const HEAD = "Then the read-only window starts at ten in the evening on the twenty-first"
  // How a stream whose clock starts 9.5 s into the meeting hears the audio it is sent again: the end of a word the first
  // stream had heard whole, then the rest of the turn, with some words timed a little otherwise than that stream timed them.
  const AGAIN = [
    { text: "first", startMs: 0, endMs: 200 },
    { text: "and", startMs: 520, endMs: 830 },
    { text: "the", startMs: 900, endMs: 1_100 },
    { text: "backfill", startMs: 1_210, endMs: 2_500 },
    { text: "runs", startMs: 2_700, endMs: 3_990 }
  ]

  /** A session whose system stream said a long turn in progress, from 1.0 to 13.5 s, and failed at 14 s. */
  function cutOff(channel: "system" | "microphone" = "system", stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
    const bench = started({}, stt)
    hear(bench, channel, 0, 14_000, { realTime: true })
    bench.provider.stream(0).partial(TURN, 1_000, 13_500, SAID)
    bench.provider.stream(0).fail("unavailable", 1006)
    return bench
  }

  /** Has the stream that was opened at 14.5 s say finished all it was sent again of the turn, and how the turn went on. */
  function sayAgainFinished(bench: Bench): void {
    const rest = [
      { text: "right", startMs: 4_200, endMs: 4_900 },
      { text: "after", startMs: 5_000, endMs: 5_800 },
      { text: "it.", startMs: 6_000, endMs: 6_800 }
    ]
    bench.provider.stream(1).final("first and the backfill runs right after it.", 0, 6_800, [...AGAIN, ...rest])
  }

  test("are stored as far as the next stream will not hear them again, so a long turn loses nothing with its stream", () => {
    const bench = cutOff()

    // Reopened half a second later, the next stream is sent the audio from 9.5 s on: its own clock starts there.
    hear(bench, "system", 14_000, 14_500, { realTime: true })
    const atReopening = times(bench)
    hear(bench, "system", 14_500, 17_000, { realTime: true })
    // It hears the end of a word the first stream had heard whole, and then the rest of the turn.
    bench.provider.stream(1).final("first and the backfill runs right after it.", 0, 6_800, [
      { text: "first", startMs: 0, endMs: 200 },
      { text: "and", startMs: 500, endMs: 800 },
      { text: "the", startMs: 900, endMs: 1_100 },
      { text: "backfill", startMs: 1_200, endMs: 2_500 },
      { text: "runs", startMs: 2_700, endMs: 4_000 },
      { text: "right", startMs: 4_200, endMs: 4_900 },
      { text: "after", startMs: 5_000, endMs: 5_800 },
      { text: "it.", startMs: 6_000, endMs: 6_800 }
    ])

    expect(framesSent(bench.provider.stream(1))[0]).toBe(9_500)
    expect(atReopening).toEqual([{ seq: 1, channel: "system", startMs: 1_000, endMs: 9_700, text: HEAD, echo: false }])
    expect(times(bench).slice(1)).toEqual([
      { seq: 2, channel: "system", startMs: 10_000, endMs: 16_300, text: "and the backfill runs right after it.", echo: false }
    ])
    expect(bench.handed[0]?.words).toEqual(SAID.slice(0, 13))
    expect(transcriptEvents(bench).map(({ seq, final }) => [seq, final])).toEqual([
      [null, false],
      [1, true],
      [2, true]
    ])
  })

  test("are stored as far as the next stream let go of their audio while its connection was made, and the rest is left to that stream", () => {
    const bench = cutOff()

    // Reopened half a second later, the next stream is sent the audio from 9.5 s on, and by the time it is connected it
    // has let go of the first second and a half of that: it will hear the meeting from 11 s on.
    hear(bench, "system", 14_000, 14_500, { realTime: true })
    hear(bench, "system", 14_500, 17_000, { realTime: true })
    const whileItConnected = times(bench).slice(1)
    bench.provider.stream(1).dropped(1_500 * 16)
    const onceItHadDropped = times(bench).slice(1)
    // Its clock still starts at 9.5 s. It hears the end of a word the first stream had heard whole, and then the rest of the turn.
    bench.provider.stream(1).final("backfill runs right after it.", 1_200, 6_800, [
      { text: "backfill", startMs: 1_200, endMs: 2_500 },
      { text: "runs", startMs: 2_700, endMs: 4_000 },
      { text: "right", startMs: 4_200, endMs: 4_900 },
      { text: "after", startMs: 5_000, endMs: 5_800 },
      { text: "it.", startMs: 6_000, endMs: 6_800 }
    ])

    expect(whileItConnected).toEqual([])
    expect(onceItHadDropped).toEqual([{ seq: 2, channel: "system", startMs: 10_000, endMs: 12_000, text: "and the backfill", echo: false }])
    expect(times(bench)).toEqual([
      { seq: 1, channel: "system", startMs: 1_000, endMs: 9_700, text: HEAD, echo: false },
      { seq: 2, channel: "system", startMs: 10_000, endMs: 12_000, text: "and the backfill", echo: false },
      { seq: 3, channel: "system", startMs: 12_200, endMs: 16_300, text: "runs right after it.", echo: false }
    ])
    expect(bench.handed.map((line) => line.words).slice(0, 2)).toEqual([SAID.slice(0, 13), SAID.slice(13, 16)])
    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_recovered:system"])
  })

  // A line that drops takes every try to open a stream with it: none of them hears a word before it fails in its turn.
  test("stay owed while the streams opened in its place fail before they have said a word, and are stored as each is sent less of them", () => {
    const bench = cutOff()

    hear(bench, "system", 14_000, 14_500, { realTime: true })
    bench.provider.stream(1).fail("unavailable", 1006)
    // Reopened a second later, at 15.5 s, the next stream is sent the audio from 10.5 s on.
    hear(bench, "system", 14_500, 15_500, { realTime: true })
    const atTheSecondReopening = times(bench).slice(1)
    bench.provider.stream(2).fail("unavailable", 1006)
    // And the one after it, two seconds later, the audio from 12.5 s on.
    hear(bench, "system", 15_500, 17_500, { realTime: true })

    expect(atTheSecondReopening).toEqual([{ seq: 2, channel: "system", startMs: 10_000, endMs: 10_600, text: "and the", echo: false }])
    expect(times(bench)).toEqual([
      { seq: 1, channel: "system", startMs: 1_000, endMs: 9_700, text: HEAD, echo: false },
      { seq: 2, channel: "system", startMs: 10_000, endMs: 10_600, text: "and the", echo: false },
      { seq: 3, channel: "system", startMs: 10_700, endMs: 13_500, text: "backfill runs", echo: false }
    ])
    expect(bench.handed.map((line) => line.words)).toEqual([SAID.slice(0, 13), SAID.slice(13, 15), SAID.slice(15)])
  })

  test("stay owed when the next stream fails having said only some of them again, and are stored as the stream after it is sent less of them", () => {
    const bench = cutOff()

    // Reopened at 14.5 s with the audio from 9.5 s on, the next stream is two words into it when it fails, at 15 s.
    hear(bench, "system", 14_000, 15_000, { realTime: true })
    bench.provider.stream(1).partial("first and", 0, 830, AGAIN.slice(0, 2))
    bench.provider.stream(1).fail("unavailable", 1006)
    // The stream after it is opened a second later and sent the audio from 11 s on: its own clock starts there.
    hear(bench, "system", 15_000, 16_000, { realTime: true })
    const atTheSecondReopening = times(bench).slice(1)
    hear(bench, "system", 16_000, 18_000, { realTime: true })
    bench.provider.stream(2).final("runs right after it.", 1_200, 5_300, [
      { text: "runs", startMs: 1_200, endMs: 2_500 },
      { text: "right", startMs: 2_700, endMs: 3_400 },
      { text: "after", startMs: 3_500, endMs: 4_300 },
      { text: "it.", startMs: 4_500, endMs: 5_300 }
    ])

    expect(framesSent(bench.provider.stream(2))[0]).toBe(11_000)
    expect(atTheSecondReopening).toEqual([
      { seq: 2, channel: "system", startMs: 10_000, endMs: 12_000, text: "and the backfill", echo: false }
    ])
    expect(times(bench).slice(2)).toEqual([
      { seq: 3, channel: "system", startMs: 12_200, endMs: 16_300, text: "runs right after it.", echo: false }
    ])
    expect(bench.handed.map((line) => line.words).slice(0, 2)).toEqual([SAID.slice(0, 13), SAID.slice(13, 16)])
  })

  test("that the next stream was to hear again are stored when the session is paused before it has said a word, and not once more when it does", () => {
    const bench = cutOff("system", { holdFinish: true })
    hear(bench, "system", 14_000, 15_000, { realTime: true })

    bench.session.pause()
    const atThePause = times(bench).slice(1)
    // Asked for its last words, the stream that was opened at 14.5 s says what it was sent of the turn, and how it went on.
    bench.provider.stream(1).final("and the backfill runs right after it.", 500, 5_400, [
      { text: "and", startMs: 500, endMs: 800 },
      { text: "the", startMs: 900, endMs: 1_100 },
      { text: "backfill", startMs: 1_200, endMs: 2_500 },
      { text: "runs", startMs: 2_700, endMs: 4_000 },
      { text: "right", startMs: 4_200, endMs: 4_500 },
      { text: "after", startMs: 4_600, endMs: 5_000 },
      { text: "it.", startMs: 5_100, endMs: 5_400 }
    ])

    expect(atThePause).toEqual([{ seq: 2, channel: "system", startMs: 10_000, endMs: 13_500, text: "and the backfill runs", echo: false }])
    expect(times(bench).slice(2)).toEqual([
      { seq: 3, channel: "system", startMs: 13_700, endMs: 14_900, text: "right after it.", echo: false }
    ])
  })

  test.each(["pause", "finish", "stop"] as const)(
    "are stored when a %s ends the next stream once it has said only some of them again, though it says no last words",
    async (input) => {
      const bench = cutOff()
      hear(bench, "system", 14_000, 15_000, { realTime: true })
      bench.provider.stream(1).partial("first and", 0, 830, AGAIN.slice(0, 2))

      await bench.session[input]()
      // Asked for its last words, or cut off, the stream closes without another word.
      await bench.clock.turn()

      expect(bench.provider.stream(1).state).toBe(input === "stop" ? "aborted" : "finished")
      expect(times(bench).slice(1)).toEqual([
        { seq: 2, channel: "system", startMs: 10_000, endMs: 13_500, text: "and the backfill runs", echo: false }
      ])
      expect(bench.handed[1]?.words).toEqual(SAID.slice(13))
    }
  )

  test("are stored when the session is paused though the next stream has said all of them again, in progress, and not once more when it says them finished", () => {
    const bench = cutOff("system", { holdFinish: true })
    hear(bench, "system", 14_000, 15_000, { realTime: true })
    const stream = bench.provider.stream(1)
    const again = [...AGAIN, { text: "right", startMs: 4_200, endMs: 4_500 }]
    stream.partial("first and the backfill runs right", 0, 4_500, again)

    bench.session.pause()
    const atThePause = times(bench).slice(1)
    stream.final("first and the backfill runs right after it.", 0, 5_400, [
      ...again,
      { text: "after", startMs: 4_600, endMs: 5_000 },
      { text: "it.", startMs: 5_100, endMs: 5_400 }
    ])

    expect(atThePause).toEqual([{ seq: 2, channel: "system", startMs: 10_000, endMs: 13_500, text: "and the backfill runs", echo: false }])
    expect(times(bench).slice(2)).toEqual([
      { seq: 3, channel: "system", startMs: 13_700, endMs: 14_900, text: "right after it.", echo: false }
    ])
  })

  // No provider times the same audio alike twice, and one word often begins at the very moment the word before it ends.
  test("are kept with what the next stream had said in progress beyond them when it fails in its turn, whatever its own timing of them", () => {
    const bench = cutOff()
    hear(bench, "system", 14_000, 15_000, { realTime: true })
    const stream = bench.provider.stream(1)

    // The first stream ended "runs" at 13.5 s of the meeting, and this one begins the word after it 10 ms before that.
    stream.partial("first and the backfill runs right", 0, 4_500, [...AGAIN, { text: "right", startMs: 3_990, endMs: 4_500 }])
    stream.fail("unavailable", 1006)
    // Paused before another stream is opened, the session stores all that is owed.
    bench.session.pause()

    expect(times(bench).slice(1)).toEqual([
      { seq: 2, channel: "system", startMs: 10_000, endMs: 14_000, text: "and the backfill runs right", echo: false }
    ])
    expect(bench.handed[1]?.words).toEqual([...SAID.slice(13), { text: "right", startMs: 13_490, endMs: 14_000 }])
  })

  test("are owed no longer once the next stream has said them finished: a finish then finds nothing of them left to store or to drop", async () => {
    const bench = cutOff()
    hear(bench, "system", 14_000, 17_000, { realTime: true })

    sayAgainFinished(bench)
    await bench.session.finish()

    expect(times(bench).slice(1)).toEqual([
      { seq: 2, channel: "system", startMs: 10_020, endMs: 16_300, text: "and the backfill runs right after it.", echo: false }
    ])
    expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 2, repeats: 0 } }])
  })

  test("are owed no longer by the time that finished line is told of: a stop that comes from inside its telling stores them no second time", () => {
    const bench = cutOff()
    hear(bench, "system", 14_000, 17_000, { realTime: true })
    bench.onEmit = (event) => {
      if (event.type === "transcript" && event.final) bench.session.stop()
    }

    sayAgainFinished(bench)

    expect(stateOf(bench)).toBe("idle")
    expect(times(bench).slice(1)).toEqual([
      { seq: 2, channel: "system", startMs: 10_020, endMs: 16_300, text: "and the backfill runs right after it.", echo: false }
    ])
  })

  test("are all stored when no stream will follow, because the failure pauses the session", () => {
    const bench = started()
    hear(bench, "system", 0, 14_000, { realTime: true })
    bench.provider.stream(0).partial(TURN, 1_000, 13_500, SAID)

    bench.provider.stream(0).fail("auth", 4001)

    expect(stateOf(bench)).toBe("paused")
    expect(times(bench)).toEqual([{ seq: 1, channel: "system", startMs: 1_000, endMs: 13_500, text: TURN, echo: false }])
  })

  test.each(["pause", "finish", "stop"] as const)("are all stored when a %s comes before the next stream is opened", async (input) => {
    const bench = cutOff()

    await bench.session[input]()
    bench.clock.advance(MINUTE)

    expect(times(bench)).toEqual([{ seq: 1, channel: "system", startMs: 1_000, endMs: 13_500, text: TURN, echo: false }])
    expect(bench.provider.streams).toHaveLength(1)
  })

  test("are dropped with a session that is discarded", () => {
    const bench = cutOff()

    bench.session.discard()

    expect(transcriptEvents(bench).filter((event) => event.final)).toEqual([])
    expect(statusOf(bench, bench.meetingId)).toBe("gone")
  })

  test("of the microphone wait in the echo filter like any line of its own, and are then stored", () => {
    const bench = cutOff("microphone")

    hear(bench, "microphone", 14_000, 14_500, { realTime: true })
    const atReopening = times(bench)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(atReopening).toEqual([])
    expect(times(bench)).toEqual([{ seq: 1, channel: "microphone", startMs: 1_000, endMs: 9_700, text: HEAD, echo: false }])
  })

  test("are left to the next stream when it will hear all of them again", () => {
    const bench = started()
    hear(bench, "system", 0, 14_000, { realTime: true })
    bench.provider.stream(0).partial("and the backfill runs", 10_000, 13_500, SAID.slice(13))
    bench.provider.stream(0).fail("unavailable", 1006)

    hear(bench, "system", 14_000, 15_000, { realTime: true })
    bench.provider.stream(1).final("and the backfill runs", 500, 4_000, [
      { text: "and", startMs: 500, endMs: 800 },
      { text: "the", startMs: 900, endMs: 1_100 },
      { text: "backfill", startMs: 1_200, endMs: 2_500 },
      { text: "runs", startMs: 2_700, endMs: 4_000 }
    ])

    expect(times(bench)).toEqual([
      { seq: 1, channel: "system", startMs: 10_000, endMs: 13_500, text: "and the backfill runs", echo: false }
    ])
  })

  test("that the stream had said finished meanwhile are not stored again", () => {
    const bench = started()
    hear(bench, "system", 0, 14_000, { realTime: true })
    const stream = bench.provider.stream(0)
    stream.partial(HEAD, 1_000, 9_700, SAID.slice(0, 13))
    stream.final(HEAD, 1_000, 9_700, SAID.slice(0, 13))

    stream.fail("unavailable", 1006)
    hear(bench, "system", 14_000, 14_500, { realTime: true })

    expect(times(bench)).toMatchObject([{ seq: 1, startMs: 1_000, endMs: 9_700 }])
  })

  test("that came with no times for their words are stored whole when they began before what the next stream hears", () => {
    const bench = started()
    hear(bench, "system", 0, 14_000, { realTime: true })
    bench.provider.stream(0).partial(TURN, 1_000, 13_500, [])
    bench.provider.stream(0).fail("unavailable", 1006)

    hear(bench, "system", 14_000, 14_500, { realTime: true })

    expect(times(bench)).toEqual([{ seq: 1, channel: "system", startMs: 1_000, endMs: 13_500, text: TURN, echo: false }])
  })
})

describe("a stream that fails when the session is not live", () => {
  test("is not replaced while the session is paused: the stream was being closed anyway", () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)
    bench.session.pause()

    bench.provider.stream(0).fail("unavailable")
    bench.clock.advance(MINUTE)

    expect(bench.provider.streams).toHaveLength(1)
    expect(notices(bench)).toEqual([])
    expect(stateOf(bench)).toBe("paused")
  })

  test("does not keep a finish waiting, and is not replaced", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)

    const finishing = bench.session.finish()
    bench.provider.stream(0).fail("unavailable")

    expect(await finishing).toEqual({ meetingId: bench.meetingId, lines: 0 })
    expect(bench.provider.streams).toHaveLength(1)
    expect(notices(bench)).toEqual([])
  })

  test("changes nothing once the session has ended: the close of a stream that was cut off in the middle of a line stores none of it", async () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).partial("The heron budget", 100, 900)
    bench.session.stop()
    const eventsBefore = bench.events.length

    // The stream hears of its end once the stop has returned, and the session of that.
    await bench.clock.turn()
    bench.clock.advance(MINUTE)

    expect(bench.provider.stream(0).state).toBe("aborted")
    expect(bench.events).toHaveLength(eventsBefore)
    expect(stored(bench, bench.meetingId)).toEqual([])
    expect(logged(bench, "stream_failed")).toEqual([])
    expect(bench.provider.streams).toHaveLength(1)
  })
})

describe("a provider's time limit", () => {
  const LIMIT = 20 * MINUTE

  /** A session at a provider with a limit, whose system stream was opened when the clock stood at 0. */
  function limited(stt: ScriptedSttOptions = {}): Bench & { meetingId: string } {
    const bench = started({}, { maxStreamMs: LIMIT, ...stt })
    hear(bench, "system", 0, 100)
    return bench
  }

  test("has a stream that nears it replaced at the next end of a turn, and not at one before", () => {
    const bench = limited()
    const old = bench.provider.stream(0)

    // The stream may live twenty minutes, and is replaced from five minutes before that on.
    bench.clock.advance(15 * MINUTE - 1)
    old.turnEnd(40)
    const early = bench.provider.streams.length
    bench.clock.advance(1)
    old.turnEnd(80)
    // Asked to finish, the old stream says its last words before it closes.
    old.final("The rollout starts on Monday.", 20, 90)
    hear(bench, "system", 100, 200)
    bench.provider.stream(1).final("The heron budget is approved.", 20, 80)

    expect(early).toBe(1)
    expect(bench.provider.streams).toHaveLength(2)
    expect([old.state, framesSent(old).at(-1)]).toEqual(["finished", 80])
    expect(framesSent(bench.provider.stream(1))).toEqual([100, 120, 140, 160, 180])
    // The old stream's last words are kept, and the new stream's lines are timed from the first frame it was sent.
    expect(times(bench)).toMatchObject([
      { seq: 1, startMs: 20, endMs: 90 },
      { seq: 2, startMs: 120, endMs: 180 }
    ])
    expect(logged(bench, "stream_replaced")).toMatchObject([{ fields: { meetingId: bench.meetingId, channel: "system" } }])
    expect(notices(bench)).toEqual([])
  })

  test("has the stream replaced at the limit itself when no turn ends in time", () => {
    const bench = limited()

    bench.clock.advance(LIMIT - 1)
    hear(bench, "system", 100, 120)
    const early = bench.provider.streams.length
    bench.clock.advance(1)
    hear(bench, "system", 120, 160)

    expect(early).toBe(1)
    expect(bench.provider.streams).toHaveLength(2)
    expect(framesSent(bench.provider.stream(0)).at(-1)).toBe(100)
    expect(framesSent(bench.provider.stream(1))).toEqual([120, 140])
  })

  test.each([
    ["at the limit itself", 20 * MINUTE, false],
    ["at the end of a turn", 15 * MINUTE, true]
  ])(
    "keeps the last words of a stream that was replaced %s, also when they come after a line of the stream that follows it",
    async (_label, age, atTurnEnd) => {
      const bench = limited({ holdFinish: true })
      const old = bench.provider.stream(0)

      bench.clock.advance(age)
      if (atTurnEnd) old.turnEnd(80)
      hear(bench, "system", 100, 2_000)
      // The new stream, whose clock starts at 100 ms of the meeting, is heard from first: the old one is slow to say its last words.
      bench.provider.stream(1).final("The heron budget is approved.", 500, 1_500)
      old.final("The rollout starts on Monday.", 0, 90)
      old.close()
      const finishing = bench.session.finish()
      bench.provider.stream(1).close()
      await finishing

      expect(times(bench)).toMatchObject([
        { seq: 1, startMs: 600, endMs: 1_600 },
        { seq: 2, startMs: 0, endMs: 90 }
      ])
      expect(logged(bench, "ended")).toMatchObject([{ fields: { lines: 2, repeats: 0 } }])
    }
  )

  test("leaves the audio a replaced stream heard to that stream: one opened after the new stream fails is sent none of it, and no line is stored twice", () => {
    const bench = limited()
    bench.clock.advance(LIMIT)
    hear(bench, "system", 100, 200)
    // Asked to finish at the first of those frames, the old stream says its last words before it closes.
    bench.provider.stream(0).final("The rollout starts on Monday.", 20, 90)

    bench.provider.stream(1).fail("unavailable", 1006)
    bench.clock.advance(reconnectDelayMs(1))
    hear(bench, "system", 200, 300)
    // Sent the first 100 ms again, the stream would say the old stream's line once more, and nothing would know it for a repeat.
    bench.provider.stream(2).final("The heron budget is approved.", 20, 80)

    expect(framesSent(bench.provider.stream(2))).toEqual([100, 120, 140, 160, 180, 200, 220, 240, 260, 280])
    expect(times(bench)).toMatchObject([
      { seq: 1, startMs: 20, endMs: 90 },
      { seq: 2, startMs: 120, endMs: 180 }
    ])
  })

  test("is each stream's own: a channel whose stream was opened later is replaced later", () => {
    const bench = limited()
    bench.clock.advance(10 * MINUTE)
    hear(bench, "microphone", 100, 200)

    bench.clock.advance(LIMIT - 10 * MINUTE)
    hear(bench, "system", 100, 200)
    hear(bench, "microphone", 200, 300)

    expect(bench.provider.streams).toHaveLength(3)
    expect(framesSent(bench.provider.stream(2))[0]).toBe(100)
    expect(framesSent(bench.provider.stream(1))).toHaveLength(10)
  })

  test("is nothing a stream is replaced for when its provider names none", () => {
    const bench = started()
    hear(bench, "system", 0, 100)

    bench.clock.advance(4 * 60 * MINUTE)
    bench.provider.stream(0).turnEnd(80)
    hear(bench, "system", 100, 200)

    expect(bench.provider.streams).toHaveLength(1)
  })
})

describe("pause", () => {
  /** A session with a stream on each channel, paused. */
  function paused(): Bench & { meetingId: string } {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    bench.session.pause()
    // Asked to finish, the system's stream says its last words before it closes.
    bench.provider.stream(0).final("The rollout starts on Monday.", 700, 950)
    return bench
  }

  test("finishes the streams, which a provider bills for while they are open, and keeps their last words", () => {
    const bench = paused()

    expect(bench.provider.streams.map((stream) => stream.state)).toEqual(["finished", "finished"])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 700, endMs: 950 }])
    expect(stateOf(bench)).toBe("paused")
  })

  test("has the frames that arrive while paused dropped and counted", () => {
    const bench = paused()

    hear(bench, "system", 1_000, 3_000)
    hear(bench, "microphone", 1_000, 1_500)
    const streams = bench.provider.streams.length
    bench.session.resume()

    expect(streams).toBe(2)
    expect(logged(bench, "frames_dropped")).toMatchObject([{ fields: { paused: 125, stray: 0, foreign: 0 } }])
  })

  test("is followed by new streams only when audio flows again after the resume, timed by the sample clock as before", () => {
    const bench = paused()
    hear(bench, "system", 1_000, 3_000)

    bench.session.resume()
    const beforeAudio = bench.provider.streams.length
    hear(bench, "system", 3_000, 4_000)
    hear(bench, "microphone", 3_000, 4_000)
    bench.provider.stream(2).final("The heron budget is approved.", 100, 500)

    expect(beforeAudio).toBe(2)
    expect(bench.provider.streams).toHaveLength(4)
    expect(framesSent(bench.provider.stream(2))[0]).toBe(3_000)
    expect(times(bench).at(-1)).toMatchObject({ seq: 2, startMs: 3_100, endMs: 3_500 })
    // The stretch that was not heard is a pause, not a gap.
    expect(notices(bench)).toEqual([])
  })

  test("leaves no audio from before it for a stream that is reopened after the resume", () => {
    const bench = paused()
    bench.session.resume()
    hear(bench, "system", 3_000, 3_100)

    bench.provider.stream(2).fail("unavailable")
    bench.clock.advance(reconnectDelayMs(1))

    expect(framesSent(bench.provider.stream(3))).toEqual([3_000, 3_020, 3_040, 3_060, 3_080])
  })

  test("keeps for a stream that is reopened all the audio since the resume, however much was heard before the pause", () => {
    const bench = started()
    hear(bench, "system", 0, 8_000)
    bench.session.pause()
    bench.session.resume()
    hear(bench, "system", 10_000, 13_000)

    bench.provider.stream(1).fail("unavailable")
    bench.clock.advance(reconnectDelayMs(1))
    const replayed = framesSent(bench.provider.stream(2))

    expect(replayed).toHaveLength(150)
    expect([replayed[0], replayed.at(-1)]).toEqual([10_000, 12_980])
  })

  test("keeps the last words of a stream it closed even when they arrive after a line of the stream that followed it", () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)
    bench.session.pause()
    bench.session.resume()
    hear(bench, "system", 3_000, 4_000)

    // The stream from before the pause is slow to say its last words: the new one is heard from first.
    bench.provider.stream(1).final("The heron budget is approved.", 100, 500)
    bench.provider.stream(0).final("The rollout starts on Monday.", 700, 950)

    expect(times(bench)).toMatchObject([
      { seq: 1, startMs: 3_100, endMs: 3_500 },
      { seq: 2, startMs: 700, endMs: 950 }
    ])
  })

  // A stream that was asked to finish closes when its provider has said its last words: seconds later, at the most five.
  test("leaves the channel to the stream that followed when the stream it closed closes only after that one was opened", () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000)
    bench.session.pause()
    bench.session.resume()
    hear(bench, "system", 3_000, 3_100)

    bench.provider.stream(0).close()
    hear(bench, "system", 3_100, 3_200)
    bench.session.pause()

    expect(bench.provider.streams).toHaveLength(2)
    expect(framesSent(bench.provider.stream(1))).toEqual([3_000, 3_020, 3_040, 3_060, 3_080, 3_100, 3_120, 3_140, 3_160, 3_180])
    // The stream that followed is still the channel's own: it is the one the second pause asks to finish.
    expect(bench.provider.streams.map((stream) => stream.state)).toEqual(["finished", "finished"])
  })

  test("cancels the reopening of a stream that had failed", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).fail("unavailable")

    bench.session.pause()
    bench.clock.advance(MINUTE)

    expect(bench.provider.streams).toHaveLength(1)
  })

  test("leaves a channel whose stream had failed to be heard again after the resume: its next frame opens a stream", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).fail("unavailable")

    bench.session.pause()
    bench.session.resume()
    hear(bench, "system", 3_000, 3_100)
    bench.provider.stream(1).final("The heron budget is approved.", 20, 80)

    expect(framesSent(bench.provider.stream(1))).toEqual([3_000, 3_020, 3_040, 3_060, 3_080])
    expect(stored(bench, bench.meetingId)).toMatchObject([{ seq: 1, startMs: 3_020, endMs: 3_080 }])
    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_recovered:system"])
  })
})

describe("the timing of a line", () => {
  test("is logged with the line's number: how long after the audio of its last word arrived the line was stored", () => {
    const bench = started()
    // Each frame arrives as it is spoken: the frame that ends 900 ms in arrives when the clock stands at 880.
    hear(bench, "system", 0, 1_500, { realTime: true })

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 1_000, [
      { text: "The", startMs: 200, endMs: 300 },
      { text: "rollout", startMs: 320, endMs: 900 }
    ])

    expect(logged(bench, "line_timing")).toEqual([
      { level: "info", scope: "live", event: "line_timing", fields: { meetingId: bench.meetingId, seq: 1, channel: "system", sttMs: 620 } }
    ])
  })

  test("goes by the end of the line when the provider gave no words", () => {
    const bench = started()
    hear(bench, "system", 0, 1_500, { realTime: true })

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 1_000, [])

    expect(logged(bench, "line_timing")).toMatchObject([{ fields: { seq: 1, sttMs: 520 } }])
  })

  test("of a microphone line runs until the line is stored, which is after its wait in the echo filter", () => {
    const bench = started()
    hear(bench, "microphone", 0, 1_500, { realTime: true })

    bench.provider.stream(0).final("We ship the okapi census on Friday.", 200, 900)
    bench.clock.advance(ECHO_HOLD_MS)

    expect(logged(bench, "line_timing")).toMatchObject([{ fields: { seq: 1, channel: "microphone", sttMs: 620 + ECHO_HOLD_MS } }])
  })

  test("is not logged for a line whose audio the session no longer holds", () => {
    const bench = started()
    hear(bench, "system", 0, REPLAY_MS + 2 * SECOND, { realTime: true })

    bench.provider.stream(0).final("The rollout starts on Monday.", 200, 2 * SECOND)
    bench.provider.stream(0).final("The heron budget is approved.", 2 * SECOND, 2 * SECOND + 20)

    expect(stored(bench, bench.meetingId)).toHaveLength(2)
    expect(logged(bench, "line_timing")).toMatchObject([{ fields: { seq: 2, sttMs: REPLAY_MS } }])
  })
})

describe("a session whose provider's key was forgotten or replaced", () => {
  test("is paused, with a notice for each channel: its streams are finished, and none is opened in place of one that had failed", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    hear(bench, "microphone", 0, 1_000)
    bench.provider.stream(0).fail("unavailable", 1011)

    bench.session.keyChanged("assemblyai")
    bench.clock.advance(10 * MINUTE)

    expect(notices(bench)).toEqual(["stt_reconnecting:system", "stt_key_changed:microphone", "stt_key_changed:system"])
    expect(states(bench).slice(2)).toEqual(["paused:stt_key_changed"])
    expect(statusOf(bench, bench.meetingId)).toBe("paused")
    expect(bench.provider.streams.map((stream) => stream.state)).toEqual(["failed", "finished"])
  })

  test("asks for the provider again when it is resumed, and opens its next stream at that one", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.session.keyChanged("assemblyai")
    const askedBefore = bench.providerAsked

    bench.session.resume()
    hear(bench, "system", 5_000, 5_100)

    expect(bench.providerAsked).toBe(askedBefore + 1)
    expect(framesSent(bench.provider.stream(1))).toEqual([5_000, 5_020, 5_040, 5_060, 5_080])
    expect(states(bench).slice(2)).toEqual(["paused:stt_key_changed", "live:resume"])
  })

  test("is left as it is when the key is another provider's", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)

    bench.session.keyChanged("deepgram")

    expect(stateOf(bench)).toBe("live")
    expect(notices(bench)).toEqual([])
    expect(bench.provider.stream(0).state).toBe("open")
  })

  test("is left as it is when it takes the words of a client that did its own listening, which no key has a part in", () => {
    const bench = started({ source: "transcript" })

    bench.session.keyChanged("assemblyai")

    expect(stateOf(bench)).toBe("live")
    expect(notices(bench)).toEqual([])
  })

  test("is told nothing more while it is paused: a resume asks for the provider again, whatever the pause was for", () => {
    const bench = started()
    hear(bench, "system", 0, 1_000)
    bench.session.pause()

    bench.session.keyChanged("assemblyai")

    expect(notices(bench)).toEqual([])
    expect(states(bench).slice(2)).toEqual(["paused:pause"])
  })

  test("is nothing to a core that holds no session", () => {
    const bench = openBench()

    bench.session.keyChanged("assemblyai")

    expect(bench.events).toEqual([])
  })
})
