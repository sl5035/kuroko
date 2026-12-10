import { describe, expect, test } from "vitest"
import { createSttMeter, STT_USAGE_SAVE_MS, type MeteredStream, type SttMeter } from "../../src/live/sttMeter"
import { seededRandom } from "../../src/platform/random"
import { deleteMeeting, insertMeeting, openStore, type Db } from "../../src/store/index"
import { MemoryLogger, type LogRecord } from "../../src/testing/index"
import { CountingClock, ownTempHome } from "../platform/support"
import { closing } from "../store/support"
import { START } from "./support"

const MEETING = "meeting-1"
/** 2027-02-14T00:00:00.000Z: the first moment after the last day Deepgram's price is known to hold. */
const PRICE_OVER = Date.UTC(2027, 1, 14)
const REFUSE_INSERT = "CREATE TRIGGER refuse_row BEFORE INSERT ON stt_usage BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"
const REFUSE_UPDATE = "CREATE TRIGGER refuse_count BEFORE UPDATE ON stt_usage BEGIN SELECT RAISE(ABORT, 'refused by the test'); END"

/** A stream's row as the table holds it. */
interface Row {
  id: string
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

/** A clock whose time of day a test sets forward or back, as a Mac's can be set, while the time that only moves forward goes on. */
class CorrectedClock extends CountingClock {
  correctionMs = 0

  override now(): number {
    return super.now() + this.correctionMs
  }
}

/** A meter over a migrated database of the test's own that holds one meeting, on a clock that counts the timers set on it. */
function setup(start = START): { db: Db; clock: CorrectedClock; logger: MemoryLogger; meter: SttMeter } {
  const clock = new CorrectedClock(start)
  const logger = new MemoryLogger()
  const db = closing(openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: null }))
  insertMeeting(db, { id: MEETING, title: null, startedAt: new Date(start).toISOString(), keep: true })
  return { db, clock, logger, meter: createSttMeter({ db, clock, random: seededRandom(1), logger }) }
}

/** A stream of that meeting at Deepgram, on the system channel, given no key terms and sent nothing; `fields` says what is otherwise. */
function metered(fields: Partial<MeteredStream> = {}): MeteredStream {
  return { meetingId: MEETING, channel: "system", provider: "deepgram", keyterms: false, sentSamples: () => 0, ...fields }
}

/** Every stream's row, in the order the streams were opened. */
function rows(db: Db): Row[] {
  return db.all<Row>("SELECT * FROM stt_usage ORDER BY rowid")
}

/** What a write the database refused leaves in the log: which stream, and why by the error's name and code alone. */
function refusal(provider: string, channel: string): LogRecord {
  return {
    level: "error",
    scope: "live",
    event: "stt_usage_failed",
    fields: { provider, channel, error: "Error", code: "ERR_SQLITE_ERROR" }
  }
}

describe("the meter of speech-to-text streams", () => {
  test.each([
    ["deepgram", "nova-3", "system", false],
    ["assemblyai", "assemblyai-stt-3-7-realtime", "microphone", true]
  ] as const)(
    "begins the row of a stream at %s the moment it is opened: whose it is, the model %s, when it was opened, and nothing counted yet",
    (provider, model, channel, keyterms) => {
      const { db, clock, logger, meter } = setup()
      clock.advance(1_500)

      meter.open(metered({ provider, channel, keyterms }))

      expect(rows(db)).toEqual([
        {
          id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
          meeting_id: MEETING,
          channel,
          provider,
          model,
          opened_at: "2026-10-10T09:00:01.500Z",
          open_ms: 0,
          audio_ms: 0,
          keyterms: keyterms ? 1 : 0,
          cost_usd: 0,
          closed: 0
        }
      ])
      expect(logger.records).toEqual([])
    }
  )

  test("brings the row up to date 30,000 ms after it was begun, and every 30,000 ms from then on: not a millisecond sooner", () => {
    const { db, clock, logger, meter } = setup()
    let sent = 0
    meter.open(metered({ sentSamples: () => sent }))
    const begun = rows(db)

    sent = 320_000
    clock.advance(29_999)
    const tooSoon = rows(db)
    clock.advance(1)
    const first = rows(db)
    sent = 480_000
    clock.advance(29_999)
    const tooSoonAgain = rows(db)
    clock.advance(1)

    expect(STT_USAGE_SAVE_MS).toBe(30_000)
    expect(tooSoon).toEqual(begun)
    expect(first).toEqual([{ ...begun[0], open_ms: 30_000, audio_ms: 20_000, cost_usd: expect.closeTo(0.0016, 12) }])
    expect(tooSoonAgain).toEqual(first)
    expect(rows(db)).toEqual([{ ...begun[0], open_ms: 60_000, audio_ms: 30_000, cost_usd: expect.closeTo(0.0024, 12) }])
    expect(logger.records).toEqual([])
  })

  test("counts the time a stream is open from the moment it was opened, whatever the clock read then", () => {
    const { db, clock, meter } = setup()
    clock.advance(12_345)

    const tally = meter.open(metered())
    clock.advance(29_999)
    const tooSoon = rows(db)
    clock.advance(1)
    const first = rows(db)
    clock.advance(250)
    tally.close()

    expect(tooSoon).toMatchObject([{ opened_at: "2026-10-10T09:00:12.345Z", open_ms: 0, closed: 0 }])
    expect(first).toMatchObject([{ open_ms: 30_000, closed: 0 }])
    expect(rows(db)).toMatchObject([{ open_ms: 30_250, closed: 1 }])
  })

  // A Mac's clock can be set in a meeting, by its user or from the network. AssemblyAI is priced by the time counted here.
  test.each([
    ["back", -3_600_000],
    ["forward", 3_600_000]
  ])(
    "counts the time a stream is open by the time that passed, whatever the clock says: set %s an hour, it changes nothing",
    (_way, by) => {
      const { db, clock, logger, meter } = setup()
      const tally = meter.open(metered({ provider: "assemblyai" }))

      clock.correctionMs = by
      clock.advance(30_000)
      const first = rows(db)
      clock.advance(15_000)
      tally.close()

      expect(first).toMatchObject([
        { opened_at: "2026-10-10T09:00:00.000Z", open_ms: 30_000, cost_usd: expect.closeTo(0.0025, 12), closed: 0 }
      ])
      expect(rows(db)).toMatchObject([{ open_ms: 45_000, cost_usd: expect.closeTo(0.00375, 12), closed: 1 }])
      expect(logger.records).toEqual([])
    }
  )

  // Priced where the time open and the audio sent differ: where they are alike, a meter that priced the wrong one would pass.
  test.each([
    ["deepgram", "no", 0.0016],
    ["deepgram", "some", 0.366 / 180],
    ["assemblyai", "no", 0.0025]
  ] as const)("prices a stream open 30 s that was sent 20 s of audio by what %s bills, with %s key terms", (provider, keyterms, cost) => {
    const { db, clock, meter } = setup()
    let sent = 0
    meter.open(metered({ provider, keyterms: keyterms === "some", sentSamples: () => sent }))

    sent = 320_000
    clock.advance(30_000)

    expect(rows(db)).toMatchObject([{ open_ms: 30_000, audio_ms: 20_000, cost_usd: expect.closeTo(cost, 12) }])
  })

  // Deepgram bills a stream given key terms and does not say for how much of it: the whole stream is priced with them.
  test("marks a stream told of key terms after its opening from its next write on and not before, and prices its whole length with them", () => {
    const { db, clock, logger, meter } = setup()
    let sent = 0
    const told = meter.open(metered({ channel: "system", sentSamples: () => sent }))
    meter.open(metered({ channel: "microphone", sentSamples: () => sent }))
    clock.advance(10_000)
    sent = 320_000
    told.keytermsSent()
    const atOnce = rows(db)
    clock.advance(19_999)
    const tooSoon = rows(db)
    clock.advance(1)
    const first = rows(db)
    clock.advance(30_000)

    expect(atOnce).toMatchObject([
      { keyterms: 0, open_ms: 0, audio_ms: 0 },
      { keyterms: 0, open_ms: 0, audio_ms: 0 }
    ])
    expect(tooSoon).toEqual(atOnce)
    expect(first).toMatchObject([
      { channel: "system", keyterms: 1, open_ms: 30_000, audio_ms: 20_000, cost_usd: expect.closeTo(0.366 / 180, 12) },
      { channel: "microphone", keyterms: 0, open_ms: 30_000, audio_ms: 20_000, cost_usd: expect.closeTo(0.0016, 12) }
    ])
    expect(rows(db)).toMatchObject([
      { keyterms: 1, open_ms: 60_000, cost_usd: expect.closeTo(0.366 / 180, 12) },
      { keyterms: 0, open_ms: 60_000, cost_usd: expect.closeTo(0.0016, 12) }
    ])
    expect(logger.records).toEqual([])
  })

  test("marks a stream told of key terms at its close when no write came between", () => {
    const { db, clock, meter } = setup()
    const tally = meter.open(metered())
    clock.advance(1_000)
    tally.keytermsSent()
    const told = rows(db)

    tally.close()

    expect(told).toMatchObject([{ keyterms: 0, closed: 0 }])
    expect(rows(db)).toMatchObject([{ keyterms: 1, open_ms: 1_000, closed: 1 }])
  })

  test("takes a stream told of key terms twice as told once, and writes nothing for one told after its close: no row changes, and no timer is left", () => {
    const { db, clock, meter } = setup()
    const twice = meter.open(metered({ channel: "system" }))
    const late = meter.open(metered({ channel: "microphone" }))
    twice.keytermsSent()
    twice.keytermsSent()
    clock.advance(1_000)
    twice.close()
    late.close()
    const closed = rows(db)

    late.keytermsSent()
    late.close()
    clock.advance(60_000)

    expect(closed).toMatchObject([
      { channel: "system", keyterms: 1, closed: 1 },
      { channel: "microphone", keyterms: 0, closed: 1 }
    ])
    expect(rows(db)).toEqual(closed)
    expect(clock.pendingTimers).toBe(0)
  })

  test("tries the mark of key terms again with the next write when the row could not be written", () => {
    const { db, clock, logger, meter } = setup()
    meter.open(metered()).keytermsSent()
    db.exec(REFUSE_UPDATE)
    clock.advance(30_000)
    const afterRefusal = rows(db)
    db.exec("DROP TRIGGER refuse_count")

    clock.advance(30_000)

    expect(afterRefusal).toMatchObject([{ keyterms: 0, open_ms: 0 }])
    expect(rows(db)).toMatchObject([{ keyterms: 1, open_ms: 60_000 }])
    expect(logger.records).toEqual([refusal("deepgram", "system")])
  })

  test("prices nothing more at AssemblyAI for key terms told after the opening: a stream open 30 s costs 0.0025 with them and without", () => {
    const { db, clock, meter } = setup()
    meter.open(metered({ provider: "assemblyai", channel: "system" })).keytermsSent()
    meter.open(metered({ provider: "assemblyai", channel: "microphone" }))

    clock.advance(30_000)

    expect(rows(db)).toMatchObject([
      { keyterms: 1, open_ms: 30_000, cost_usd: expect.closeTo(0.0025, 12) },
      { keyterms: 0, open_ms: 30_000, cost_usd: expect.closeTo(0.0025, 12) }
    ])
  })

  test("writes what the stream came to when it is closed, and holds no timer from then on", () => {
    const { db, clock, logger, meter } = setup()
    let sent = 0
    const tally = meter.open(metered({ sentSamples: () => sent }))
    clock.advance(45_250)
    const whileOpen = clock.pendingTimers
    sent = 480_000

    tally.close()
    const closed = rows(db)
    const onceClosed = clock.pendingTimers
    clock.advance(60_000)

    expect(closed).toMatchObject([{ open_ms: 45_250, audio_ms: 30_000, cost_usd: expect.closeTo(0.0024, 12), closed: 1 }])
    expect([whileOpen, onceClosed]).toEqual([1, 0])
    expect(rows(db)).toEqual(closed)
    expect(logger.records).toEqual([])
  })

  // A stream that the session cuts off still says that it closed afterwards, so a count is closed twice.
  test("does nothing when it is closed a second time, whatever time has passed and audio was sent since", () => {
    const { db, clock, logger, meter } = setup()
    let sent = 0
    const tally = meter.open(metered({ sentSamples: () => sent }))
    sent = 8_000
    clock.advance(1_000)
    tally.close()
    const closed = rows(db)

    sent = 32_000
    clock.advance(1_000)
    tally.close()

    expect(closed).toMatchObject([{ open_ms: 1_000, audio_ms: 500, closed: 1 }])
    expect(rows(db)).toEqual(closed)
    expect(clock.pendingTimers).toBe(0)
    expect(logger.records).toEqual([])
  })

  // The real clock reads parts of a millisecond, and the table takes whole numbers alone: unrounded, every write would be refused.
  test.each([
    [1_000.4, 327, 1_000, 20],
    [1_000.5, 328, 1_001, 21]
  ])(
    "keeps whole milliseconds: of a stream open %f ms that was sent %i samples, the row says %i ms and %i ms",
    (openFor, samples, openMs, audioMs) => {
      const { db, clock, logger, meter } = setup()
      let sent = 0
      const tally = meter.open(metered({ sentSamples: () => sent }))

      sent = samples
      clock.advance(openFor)
      tally.close()

      expect(rows(db)).toMatchObject([{ open_ms: openMs, audio_ms: audioMs, closed: 1 }])
      expect(logger.records).toEqual([])
    }
  )

  test("has no cost for a Deepgram stream opened after the last day its price is known to hold, when it opens as when it closes", () => {
    const { db, clock, meter } = setup(PRICE_OVER)
    let sent = 0
    const tally = meter.open(metered({ sentSamples: () => sent }))
    const begun = rows(db)

    sent = 720_000
    clock.advance(45_000)
    tally.close()

    expect(begun).toMatchObject([{ opened_at: "2027-02-14T00:00:00.000Z", cost_usd: null, closed: 0 }])
    expect(rows(db)).toMatchObject([{ open_ms: 45_000, audio_ms: 45_000, cost_usd: null, closed: 1 }])
  })

  // A stream is priced by the day it was opened on, so one that runs past the end of that day is still priced.
  test("prices a Deepgram stream opened in the last millisecond of that day, and goes on pricing it once the day is over", () => {
    const { db, clock, meter } = setup(PRICE_OVER - 1)
    let sent = 0
    meter.open(metered({ sentSamples: () => sent }))
    const begun = rows(db)

    sent = 320_000
    clock.advance(30_000)

    expect(begun).toMatchObject([{ opened_at: "2027-02-13T23:59:59.999Z", cost_usd: 0 }])
    expect(rows(db)).toMatchObject([{ open_ms: 30_000, cost_usd: expect.closeTo(0.0016, 12) }])
  })

  test("keeps a count of each stream, with a row and a timer of its own: one that is closed leaves the other counting", () => {
    const { db, clock, meter } = setup()
    const first = meter.open(metered({ channel: "system" }))
    clock.advance(10_000)
    meter.open(metered({ channel: "microphone" }))
    const both = clock.pendingTimers

    first.close()
    const one = clock.pendingTimers
    clock.advance(30_000)

    expect([both, one, clock.pendingTimers]).toEqual([2, 1, 1])
    expect(rows(db)).toMatchObject([
      { channel: "system", open_ms: 10_000, closed: 1 },
      { channel: "microphone", open_ms: 30_000, closed: 0 }
    ])
    expect(new Set(rows(db).map((row) => row.id)).size).toBe(2)
  })

  // A stream must go on as it was: nobody is left unheard because the row that counts their stream could not be written.
  test("does not fail a stream whose row cannot be begun: it logs which stream, and why by the error's name alone, and counts on", () => {
    const { db, clock, logger, meter } = setup()
    db.exec(REFUSE_INSERT)

    const tally = meter.open(metered({ provider: "assemblyai", channel: "microphone" }))
    const whileOpen = clock.pendingTimers
    clock.advance(30_000)
    expect(() => tally.close()).not.toThrow()

    expect(rows(db)).toEqual([])
    expect(logger.records).toEqual([refusal("assemblyai", "microphone")])
    expect([whileOpen, clock.pendingTimers]).toEqual([1, 0])
  })

  test("does not fail a stream whose row cannot be brought up to date either, and tries again 30,000 ms later", () => {
    const { db, clock, logger, meter } = setup()
    meter.open(metered())
    db.exec(REFUSE_UPDATE)

    clock.advance(30_000)
    const afterRefusal = { logged: [...logger.records], timers: clock.pendingTimers, rows: rows(db) }
    db.exec("DROP TRIGGER refuse_count")
    clock.advance(30_000)

    expect(afterRefusal).toMatchObject({ logged: [refusal("deepgram", "system")], timers: 1, rows: [{ open_ms: 0, closed: 0 }] })
    expect(rows(db)).toMatchObject([{ open_ms: 60_000, closed: 0 }])
    expect(logger.records).toHaveLength(1)
  })

  test("ends the count of a stream whose row cannot be closed all the same: the failure is logged, and no timer is left", () => {
    const { db, clock, logger, meter } = setup()
    const tally = meter.open(metered())
    clock.advance(1_000)
    db.exec(REFUSE_UPDATE)

    expect(() => tally.close()).not.toThrow()

    expect(logger.records).toEqual([refusal("deepgram", "system")])
    expect(clock.pendingTimers).toBe(0)
    expect(rows(db)).toMatchObject([{ open_ms: 0, closed: 0 }])
  })

  test("goes on counting a stream whose meeting was erased meanwhile, in a row that names no meeting from then on", () => {
    const { db, clock, logger, meter } = setup()
    let sent = 0
    const tally = meter.open(metered({ sentSamples: () => sent }))

    deleteMeeting(db, MEETING)
    sent = 320_000
    clock.advance(30_000)
    const afterTimer = rows(db)
    clock.advance(5_000)
    tally.close()

    expect(afterTimer).toMatchObject([{ meeting_id: null, open_ms: 30_000, audio_ms: 20_000, closed: 0 }])
    expect(rows(db)).toMatchObject([{ meeting_id: null, open_ms: 35_000, audio_ms: 20_000, closed: 1 }])
    expect(logger.records).toEqual([])
  })
})
