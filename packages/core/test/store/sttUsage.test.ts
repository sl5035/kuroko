import path from "node:path"
import { describe, expect, test } from "vitest"
import {
  closeSttUsageLeftOpen,
  deleteMeeting,
  insertMeeting,
  insertSttUsage,
  migrate,
  MIGRATIONS,
  openDatabase,
  sttSpendSince,
  sttUsageSummary,
  updateSttUsage,
  type Db,
  type SttUsage
} from "../../src/store/index"
import { MemoryLogger } from "../../src/testing/index"
import { closing, planOf, tempDir } from "./support"

/** A database of this build's schema that holds the one meeting the streams below were opened for. */
function openMigrated(): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "kuroko.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  migrate(db, MIGRATIONS, { logger: new MemoryLogger() })
  insertMeeting(db, { id: "meeting-1", title: "Launch review", startedAt: "2026-12-04T09:00:00.000Z", keep: true })
  return db
}

/** A stream of that meeting that has closed; `fields` says what is otherwise. */
function stream(fields: Partial<SttUsage> = {}): SttUsage {
  return {
    id: "stream-a",
    meetingId: "meeting-1",
    channel: "system",
    provider: "deepgram",
    model: "nova-3",
    openedAt: "2026-12-04T09:00:00.000Z",
    openMs: 60_000,
    audioMs: 45_000,
    keyterms: false,
    costUsd: 0.0036,
    closed: true,
    ...fields
  }
}

/** Keeps one stream for each set of fields, each under an id of its own. */
function keep(db: Db, ...streams: Partial<SttUsage>[]): void {
  streams.forEach((fields, index) => insertSttUsage(db, stream({ id: `stream-${index + 1}`, ...fields })))
}

/** What the rows say that an update writes, and the meeting each names. */
function counts(db: Db): unknown[] {
  return db.all("SELECT id, meeting_id, open_ms, audio_ms, cost_usd, closed FROM stt_usage ORDER BY id")
}

describe("insertSttUsage", () => {
  test("keeps a stream as one row, each member in its own column", () => {
    const db = openMigrated()

    insertSttUsage(db, stream())

    expect(db.all("SELECT * FROM stt_usage")).toEqual([
      {
        id: "stream-a",
        meeting_id: "meeting-1",
        channel: "system",
        provider: "deepgram",
        model: "nova-3",
        opened_at: "2026-12-04T09:00:00.000Z",
        open_ms: 60_000,
        audio_ms: 45_000,
        keyterms: 0,
        cost_usd: 0.0036,
        closed: 1
      }
    ])
  })

  test("keeps a stream that was given key terms, is still open, has no known price and names no meeting", () => {
    const db = openMigrated()

    insertSttUsage(db, stream({ meetingId: null, channel: "microphone", keyterms: true, costUsd: null, closed: false }))

    expect(db.all("SELECT meeting_id, channel, keyterms, cost_usd, closed FROM stt_usage")).toEqual([
      { meeting_id: null, channel: "microphone", keyterms: 1, cost_usd: null, closed: 0 }
    ])
  })

  test("refuses a stream of a meeting that is not there, and keeps nothing of it", () => {
    const db = openMigrated()

    expect(() => insertSttUsage(db, stream({ meetingId: "meeting-9" }))).toThrow(/FOREIGN KEY constraint failed/)

    expect(db.all("SELECT id FROM stt_usage")).toEqual([])
  })
})

describe("updateSttUsage", () => {
  test("changes how long the stream was open, how much it was sent, whether it was given key terms, its cost and whether it is closed, in its own row and no other", () => {
    const db = openMigrated()
    const opened = { openMs: 0, audioMs: 0, costUsd: 0, closed: false }
    keep(db, { ...opened, channel: "system" }, { ...opened, channel: "microphone" }, { ...opened, provider: "assemblyai" })
    const before = db.all("SELECT * FROM stt_usage ORDER BY id")

    updateSttUsage(db, "stream-1", { openMs: 60_000, audioMs: 45_000, keyterms: true, costUsd: 0.0036, closed: true })
    updateSttUsage(db, "stream-2", { openMs: 30_000, audioMs: 20_000, keyterms: false, costUsd: null, closed: false })

    expect(db.all("SELECT * FROM stt_usage ORDER BY id")).toEqual([
      { ...before[0], open_ms: 60_000, audio_ms: 45_000, keyterms: 1, cost_usd: 0.0036, closed: 1 },
      { ...before[1], open_ms: 30_000, audio_ms: 20_000, keyterms: 0, cost_usd: null, closed: 0 },
      before[2]
    ])
    expect(before).toHaveLength(3)
  })

  // A meeting that is not kept is deleted while its stream may still be closing: the last count must not name it again.
  test("leaves the row naming no meeting when the meeting was deleted meanwhile", () => {
    const db = openMigrated()
    keep(db, { openMs: 0, audioMs: 0, costUsd: 0, closed: false })
    deleteMeeting(db, "meeting-1")

    updateSttUsage(db, "stream-1", { openMs: 60_000, audioMs: 45_000, keyterms: false, costUsd: 0.0036, closed: true })

    expect(counts(db)).toEqual([{ id: "stream-1", meeting_id: null, open_ms: 60_000, audio_ms: 45_000, cost_usd: 0.0036, closed: 1 }])
  })

  test("changes nothing, and throws nothing, for an id no row has", () => {
    const db = openMigrated()
    keep(db, { openMs: 0, audioMs: 0, costUsd: 0, closed: false })

    updateSttUsage(db, "stream-9", { openMs: 60_000, audioMs: 45_000, keyterms: false, costUsd: 0.0036, closed: true })

    expect(counts(db)).toEqual([{ id: "stream-1", meeting_id: "meeting-1", open_ms: 0, audio_ms: 0, cost_usd: 0, closed: 0 }])
  })
})

describe("closeSttUsageLeftOpen", () => {
  test("closes every row that is still open as it stands, says how many there were, and finds none the second time", () => {
    const db = openMigrated()
    keep(
      db,
      { openMs: 30_000, audioMs: 20_000, costUsd: 0.0016, closed: false },
      { openMs: 60_000, audioMs: 45_000, costUsd: 0.0036, closed: true },
      { openMs: 90_000, audioMs: 0, costUsd: null, closed: false }
    )

    const closed = [closeSttUsageLeftOpen(db), closeSttUsageLeftOpen(db)]

    expect(closed).toEqual([2, 0])
    expect(counts(db)).toEqual([
      { id: "stream-1", meeting_id: "meeting-1", open_ms: 30_000, audio_ms: 20_000, cost_usd: 0.0016, closed: 1 },
      { id: "stream-2", meeting_id: "meeting-1", open_ms: 60_000, audio_ms: 45_000, cost_usd: 0.0036, closed: 1 },
      { id: "stream-3", meeting_id: "meeting-1", open_ms: 90_000, audio_ms: 0, cost_usd: null, closed: 1 }
    ])
  })

  test("finds nothing to close while no stream has been kept", () => {
    expect(closeSttUsageLeftOpen(openMigrated())).toBe(0)
  })
})

describe("sttUsageSummary", () => {
  const SINCE = "2026-12-01T00:00:00.000Z"

  test("is empty while no stream has been kept", () => {
    expect(sttUsageSummary(openMigrated(), { since: SINCE })).toEqual([])
  })

  test("totals the streams, the time open, the audio sent and the cost of each provider on each day", () => {
    const db = openMigrated()
    keep(
      db,
      { provider: "assemblyai", openMs: 60_000, audioMs: 45_000, costUsd: 0.005, openedAt: "2026-12-05T08:00:00.000Z" },
      { openMs: 60_000, audioMs: 45_000, costUsd: 0.0036 },
      { openMs: 30_000, audioMs: 20_000, costUsd: 0.0016, openedAt: "2026-12-04T17:30:00.000Z", channel: "microphone" }
    )

    expect(sttUsageSummary(db, { since: SINCE })).toEqual([
      { day: "2026-12-04", provider: "deepgram", streams: 2, openMs: 90_000, audioMs: 65_000, costUsd: 0.0052 },
      { day: "2026-12-05", provider: "assemblyai", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.005 }
    ])
  })

  test("lists the days in order, and the providers of a day by name", () => {
    const db = openMigrated()
    keep(
      db,
      { openedAt: "2026-12-05T08:00:00.000Z", provider: "deepgram" },
      { openedAt: "2026-12-03T08:00:00.000Z", provider: "deepgram" },
      { openedAt: "2026-12-05T09:00:00.000Z", provider: "assemblyai" },
      { openedAt: "2026-12-04T08:00:00.000Z", provider: "deepgram" },
      { openedAt: "2026-12-03T10:00:00.000Z", provider: "assemblyai" }
    )

    expect(sttUsageSummary(db, { since: SINCE }).map(({ day, provider }) => [day, provider])).toEqual([
      ["2026-12-03", "assemblyai"],
      ["2026-12-03", "deepgram"],
      ["2026-12-04", "deepgram"],
      ["2026-12-05", "assemblyai"],
      ["2026-12-05", "deepgram"]
    ])
  })

  test("takes a day to be a day in UTC: a stream opened a millisecond before midnight and one at midnight are a day apart", () => {
    const db = openMigrated()
    keep(db, { openedAt: "2026-12-04T23:59:59.999Z" }, { openedAt: "2026-12-05T00:00:00.000Z" })

    expect(sttUsageSummary(db, { since: SINCE }).map(({ day, streams }) => [day, streams])).toEqual([
      ["2026-12-04", 1],
      ["2026-12-05", 1]
    ])
  })

  test("leaves out whole a stream opened before `since`, however long it stayed open, and takes the one opened at that very moment", () => {
    const db = openMigrated()
    keep(
      db,
      { openedAt: "2026-12-04T08:59:59.999Z", openMs: 3_600_000, audioMs: 7 },
      { openedAt: "2026-12-04T09:00:00.000Z", openMs: 1_000, audioMs: 11 },
      { openedAt: "2026-12-04T09:00:00.001Z", openMs: 2_000, audioMs: 13 }
    )

    expect(sttUsageSummary(db, { since: "2026-12-04T09:00:00.000Z" })).toMatchObject([
      { day: "2026-12-04", streams: 2, openMs: 3_000, audioMs: 24 }
    ])
    expect(sttUsageSummary(db, { since: "2026-12-04T09:00:00.001Z" })).toMatchObject([
      { day: "2026-12-04", streams: 1, openMs: 2_000, audioMs: 13 }
    ])
    expect(sttUsageSummary(db, { since: "2026-12-04T09:00:00.002Z" })).toEqual([])
  })

  test("gives the cost of the streams whose price is known, and no cost at all where none is", () => {
    const db = openMigrated()
    const unpriced = { provider: "assemblyai", costUsd: null }
    keep(db, { costUsd: null }, { costUsd: 0.004 }, unpriced, unpriced)

    expect(sttUsageSummary(db, { since: SINCE }).map(({ provider, streams, costUsd }) => [provider, streams, costUsd])).toEqual([
      ["assemblyai", 2, null],
      ["deepgram", 2, 0.004]
    ])
  })

  test("counts a stream that is still open, as far as its row has been brought", () => {
    const db = openMigrated()
    keep(db, { openMs: 30_000, audioMs: 20_000, costUsd: 0.0016, closed: false }, { openMs: 60_000, audioMs: 45_000, costUsd: 0.0036 })

    expect(sttUsageSummary(db, { since: SINCE })).toEqual([
      { day: "2026-12-04", provider: "deepgram", streams: 2, openMs: 90_000, audioMs: 65_000, costUsd: 0.0052 }
    ])
  })

  test("counts a stream whose meeting has been deleted since, as it did before", () => {
    const db = openMigrated()
    keep(db, {})
    const before = sttUsageSummary(db, { since: SINCE })

    deleteMeeting(db, "meeting-1")

    expect(before).toEqual([{ day: "2026-12-04", provider: "deepgram", streams: 1, openMs: 60_000, audioMs: 45_000, costUsd: 0.0036 }])
    expect(sttUsageSummary(db, { since: SINCE })).toEqual(before)
  })

  // The plan is of a search of the test's own: it holds the index and what the index serves, not the summary's own statement.
  test("has an index to go through: a search for the streams opened since a moment is served by the one on that time", () => {
    const db = openMigrated()

    const plan = db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT provider FROM stt_usage WHERE opened_at >= ?", SINCE)

    expect(plan.map((step) => step.detail)).toEqual([expect.stringMatching(/^SEARCH stt_usage USING INDEX stt_usage_opened_at /)])
  })
})

describe("sttSpendSince", () => {
  const SINCE = "2026-12-04T09:00:00.000Z"

  test("is nothing while no stream has been kept", () => {
    expect(sttSpendSince(openMigrated(), SINCE)).toBe(0)
  })

  test("sums the cost of the streams opened after `since`, and leaves out the one opened at that very moment", () => {
    const db = openMigrated()
    keep(
      db,
      { openedAt: "2026-12-04T08:59:59.999Z", costUsd: 4 },
      { openedAt: SINCE, costUsd: 2 },
      { openedAt: "2026-12-04T09:00:00.001Z", costUsd: 1 },
      { openedAt: "2026-12-04T10:30:00.000Z", costUsd: 0.25, closed: false }
    )

    expect(sttSpendSince(db, SINCE)).toBe(1.25)
  })

  test("leaves out a stream whose cost is not known, and is nothing when none of them has one", () => {
    const db = openMigrated()
    const later = "2026-12-04T09:30:00.000Z"
    keep(db, { openedAt: later, costUsd: null }, { openedAt: later, provider: "assemblyai", costUsd: null })
    const unpricedAlone = sttSpendSince(db, SINCE)

    keep(db, { id: "stream-priced", openedAt: later, costUsd: 0.5 })

    expect(unpricedAlone).toBe(0)
    expect(sttSpendSince(db, SINCE)).toBe(0.5)
  })

  test("finds the streams by the index on when each was opened", () => {
    const db = openMigrated()

    const plan = planOf(db, (noting) => sttSpendSince(noting, SINCE))

    expect(plan).toBe("SEARCH stt_usage USING INDEX stt_usage_opened_at (opened_at>?)")
  })
})
