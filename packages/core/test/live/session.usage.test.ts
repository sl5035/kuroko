import { describe, expect, test } from "vitest"
import { reconnectDelayMs } from "../../src/live/session"
import { KurokoError } from "../../src/platform/errors"
import { insertSttUsage } from "../../src/store/index"
import { hear, logged, openBench, request, say, sentMs, sessionOn, started, type Bench } from "./support"

/** A stream's row as the table holds it, without its id. */
interface Row {
  meeting_id: string | null
  channel: string
  provider: string
  model: string
  opened_at: string
  open_ms: number
  audio_ms: number
  keyterms: number
  cost_usd: number | null
  closed: number
}

/** The rows of the streams opened on a bench, in the order the streams were opened. */
function rows(bench: Bench): Row[] {
  return bench.db.all<Row>(
    "SELECT meeting_id, channel, provider, model, opened_at, open_ms, audio_ms, keyterms, cost_usd, closed FROM stt_usage ORDER BY rowid"
  )
}

describe("a stream the session opens", () => {
  // What the count is for: Deepgram bills the audio a stream was sent, and AssemblyAI the time it was open.
  test.each([
    ["deepgram", "nova-3", 0.0036],
    ["assemblyai", "assemblyai-stt-3-7-realtime", 0.005]
  ] as const)(
    "is kept as a row that prices 60 s open and 45 s of audio as %s bills them, while it is open and once the meeting is finished",
    async (name, model, cost) => {
      const bench = started({}, { name })
      hear(bench, "system", 0, 45_000, { realTime: true })
      bench.clock.advance(15_000)
      const whileOpen = rows(bench)

      await bench.session.finish()

      const row = {
        meeting_id: bench.meetingId,
        channel: "system",
        provider: name,
        model,
        opened_at: "2026-10-10T09:00:00.000Z",
        open_ms: 60_000,
        audio_ms: 45_000,
        keyterms: 0,
        cost_usd: expect.closeTo(cost, 12)
      }
      expect(whileOpen).toEqual([{ ...row, closed: 0 }])
      expect(rows(bench)).toEqual([{ ...row, closed: 1 }])
    }
  )

  test("has its row brought up to date 30,000 ms after it was opened and not a millisecond sooner: hearing audio writes nothing", () => {
    const bench = started({}, { name: "deepgram" })
    hear(bench, "system", 0, 20_000, { realTime: true })
    bench.clock.advance(9_999)
    const tooSoon = rows(bench)

    bench.clock.advance(1)

    expect(tooSoon).toMatchObject([{ open_ms: 0, audio_ms: 0, cost_usd: 0, closed: 0 }])
    expect(rows(bench)).toMatchObject([{ open_ms: 30_000, audio_ms: 20_000, cost_usd: expect.closeTo(0.0016, 12), closed: 0 }])
  })

  test("has a row of its own on each channel, closed once a pause has closed the streams; a resume opens new ones", async () => {
    const bench = started()
    hear(bench, "system", 0, 1_000, { realTime: true })
    hear(bench, "microphone", 1_000, 2_000, { realTime: true })

    bench.session.pause()
    // A stream that is asked to finish closes once the call that asked has returned.
    await Promise.resolve()
    const paused = rows(bench)
    bench.session.resume()
    hear(bench, "system", 2_000, 3_000, { realTime: true })

    expect(paused).toMatchObject([
      { meeting_id: bench.meetingId, channel: "system", open_ms: 2_000, audio_ms: 1_000, closed: 1 },
      { meeting_id: bench.meetingId, channel: "microphone", open_ms: 1_000, audio_ms: 1_000, closed: 1 }
    ])
    expect(rows(bench)).toMatchObject([...paused, { channel: "system", opened_at: "2026-10-10T09:00:02.000Z", open_ms: 0, closed: 0 }])
  })

  test("is counted on once it was asked to finish, until it has closed: a provider can bill the wait for its last words", async () => {
    const bench = started({}, { holdFinish: true })
    hear(bench, "system", 0, 1_000, { realTime: true })

    bench.session.pause()
    await Promise.resolve()
    const asked = rows(bench)
    bench.clock.advance(1_500)
    bench.provider.stream(0).close()

    expect(asked).toMatchObject([{ open_ms: 0, audio_ms: 0, closed: 0 }])
    expect(rows(bench)).toMatchObject([{ open_ms: 2_500, audio_ms: 1_000, closed: 1 }])
    expect(bench.clock.pendingTimers).toBe(0)
  })

  test("that fails has its row closed at once; the one opened in its place counts the five seconds sent again at its next write", () => {
    const bench = started({}, { name: "deepgram" })
    hear(bench, "system", 0, 6_000, { realTime: true })

    bench.provider.stream(0).fail("unavailable")
    const failed = rows(bench)
    bench.clock.advance(reconnectDelayMs(1))
    const reopened = { rows: rows(bench), sentAgain: sentMs(bench.provider.stream(1)) }
    bench.clock.advance(29_999)
    const tooSoon = rows(bench)
    bench.clock.advance(1)
    const written = rows(bench)
    bench.session.stop()

    expect(failed).toMatchObject([{ open_ms: 6_000, audio_ms: 6_000, cost_usd: expect.closeTo(0.00048, 12), closed: 1 }])
    // The row is begun when the stream is opened, which is before the stream is sent the audio that was kept for it.
    expect(reopened).toMatchObject({ rows: [failed[0], { open_ms: 0, audio_ms: 0, cost_usd: 0, closed: 0 }], sentAgain: 5_000 })
    expect(tooSoon).toEqual(reopened.rows)
    expect(written).toMatchObject([failed[0], { open_ms: 30_000, audio_ms: 5_000, cost_usd: expect.closeTo(0.0004, 12), closed: 0 }])
    expect(rows(bench)).toEqual([failed[0], { ...written[1], closed: 1 }])
  })

  test("that its provider refuses to open leaves no row, and no count running", () => {
    const bench = started()
    bench.provider.refuseWith(new KurokoError("refused by the test"))

    hear(bench, "system", 0, 100)

    expect(bench.provider.streams).toEqual([])
    expect(rows(bench)).toEqual([])
    // The one timer is the wait to ask the provider again.
    expect(bench.clock.pendingTimers).toBe(1)
  })

  test("leaves its row when the meeting, which was not to be kept, is erased at the finish: closed, and naming no meeting", async () => {
    const bench = started({ keep: false }, { name: "deepgram" })
    hear(bench, "system", 0, 45_000, { realTime: true })
    const whileLive = rows(bench)

    await bench.session.finish()

    expect(whileLive).toMatchObject([{ meeting_id: bench.meetingId, closed: 0 }])
    expect(bench.db.all("SELECT id FROM meeting")).toEqual([])
    expect(rows(bench)).toMatchObject([
      { meeting_id: null, open_ms: 45_000, audio_ms: 45_000, cost_usd: expect.closeTo(0.0036, 12), closed: 1 }
    ])
  })

  // The user's guide lists what stays of an erased meeting from this row: a column the table gains is added to that list.
  test("leaves of an erased meeting a row with these columns and no other: when it was opened, its channel, provider and model, the time open, the audio sent, whether it was given key terms, and the cost", async () => {
    const bench = started({ keep: false }, { name: "deepgram" })
    hear(bench, "system", 0, 45_000, { realTime: true })
    bench.clock.advance(15_000)

    await bench.session.finish()

    expect(bench.db.all("SELECT id FROM meeting")).toEqual([])
    expect(bench.db.all("SELECT * FROM stt_usage")).toEqual([
      {
        // These three tell nothing of the meeting: the row's own id, the meeting it no longer names, and that its count has ended.
        id: expect.any(String),
        meeting_id: null,
        closed: 1,
        opened_at: "2026-10-10T09:00:00.000Z",
        channel: "system",
        provider: "deepgram",
        model: "nova-3",
        open_ms: 60_000,
        audio_ms: 45_000,
        keyterms: 0,
        cost_usd: expect.closeTo(0.0036, 12)
      }
    ])
  })

  // Nothing is awaited: a session that has ended must not leave a row open until the stream says that it closed.
  test.each(["discard", "stop"] as const)("has its row closed by the time a %s returns, counted to that moment", (input) => {
    const bench = started()
    hear(bench, "system", 0, 1_000, { realTime: true })
    bench.clock.advance(500)

    bench.session[input]()

    // A meeting that is discarded is erased, and its row names none; one a core stops in is kept, and named.
    const meeting = input === "stop" ? bench.meetingId : null
    expect(rows(bench)).toMatchObject([{ meeting_id: meeting, open_ms: 1_500, audio_ms: 1_000, closed: 1 }])
  })

  // The count must never cost a meeting its words.
  test("is opened, sent its audio and heard all the same when its row cannot be written: the failure is logged, once", () => {
    const bench = started()
    bench.db.exec("CREATE TRIGGER refuse_row BEFORE INSERT ON stt_usage BEGIN SELECT RAISE(ABORT, 'refused by the test'); END")

    hear(bench, "system", 0, 1_000)
    bench.provider.stream(0).final("The rollout starts on Monday.", 100, 900)

    expect(rows(bench)).toEqual([])
    expect(sentMs(bench.provider.stream(0))).toBe(1_000)
    expect(bench.handed).toHaveLength(1)
    expect(logged(bench, "stt_usage_failed")).toEqual([
      {
        level: "error",
        scope: "live",
        event: "stt_usage_failed",
        fields: { provider: "assemblyai", channel: "system", error: "Error", code: "ERR_SQLITE_ERROR" }
      }
    ])
  })
})

describe("a session that takes transcript events", () => {
  test("opens no stream, so what it is said leaves no row", () => {
    const bench = openBench()
    bench.session.start(request({ source: "transcript" }))

    say(bench, { type: "final", channel: "system", text: "The rollout starts on Monday.", startMs: 0, endMs: 900 })

    expect(bench.handed).toHaveLength(1)
    expect(rows(bench)).toEqual([])
  })
})

describe("recover", () => {
  test("closes the rows a process that died left open, as they stand, and logs how many there were", () => {
    const bench = started()
    hear(bench, "system", 0, 31_000, { realTime: true })
    hear(bench, "microphone", 31_000, 32_000)
    const left = rows(bench)

    sessionOn(bench).recover()

    expect(left).toMatchObject([
      { channel: "system", open_ms: 30_000, audio_ms: 30_000, closed: 0 },
      { channel: "microphone", open_ms: 0, audio_ms: 0, closed: 0 }
    ])
    expect(rows(bench)).toEqual(left.map((row) => ({ ...row, closed: 1 })))
    expect(logged(bench, "stt_usage_closed")).toEqual([{ level: "info", scope: "live", event: "stt_usage_closed", fields: { rows: 2 } }])
    expect(logged(bench, "recovered")).toEqual([
      { level: "info", scope: "live", event: "recovered", fields: { interrupted: 1, erased: 0 } }
    ])
  })

  test("closes the rows of a meeting that was not to be kept as well, once it has erased the meeting: they name none", () => {
    const bench = started({ keep: false })
    hear(bench, "system", 0, 1_000, { realTime: true })

    sessionOn(bench).recover()

    expect(rows(bench)).toMatchObject([{ meeting_id: null, channel: "system", closed: 1 }])
    expect(logged(bench, "stt_usage_closed")).toMatchObject([{ fields: { rows: 1 } }])
  })

  test("closes a row that was left open though no meeting was left unfinished, and logs that alone", () => {
    const bench = openBench()
    insertSttUsage(bench.db, {
      id: "stream-1",
      meetingId: null,
      channel: "system",
      provider: "deepgram",
      model: "nova-3",
      openedAt: "2026-10-09T09:00:00.000Z",
      openMs: 30_000,
      audioMs: 20_000,
      keyterms: false,
      costUsd: 0.0016,
      closed: false
    })

    bench.session.recover()

    expect(rows(bench)).toMatchObject([{ open_ms: 30_000, audio_ms: 20_000, cost_usd: 0.0016, closed: 1 }])
    expect(bench.logger.records).toEqual([{ level: "info", scope: "live", event: "stt_usage_closed", fields: { rows: 1 } }])
  })
})
