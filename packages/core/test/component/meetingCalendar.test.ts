import type { EventName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { isoTime } from "../../src/ingest/encoding"
import { memorySecrets } from "../../src/platform/secrets"
import { insertAccount, readCalendarEvents, replaceCalendarWindow, saveCalendarRead, type CalendarRow } from "../../src/store/index"
import { FakeClock, ScriptedStt, type TestCore } from "../../src/testing/index"
import { ownTestCore, STT_KEYS } from "../server/support"
import { ownConnection } from "./support"

// Made up: the account, the meeting, its people and their addresses.

/** When the Mac woke: every core here starts then, and its meeting starts two minutes later and lasts half an hour. */
const WOKE = Date.parse("2026-12-07T14:58:00.000Z")
const START = WOKE + 120_000
const END = START + 1_800_000
const HOUR = 3_600_000
/** A Google account the core does not run: the calendar's job reads nothing of it and records nothing over its rows. */
const GOOGLE_ACCOUNT = "made-up-calendar"
const HEARD: EventName[] = ["calendar.changed", "session.state"]
const MEETING: CalendarRow = {
  eventId: "evt-made-up-ledger-review",
  startsAt: isoTime(START),
  endsAt: isoTime(END),
  title: "Made-up ledger review",
  description: "",
  organizer: null,
  attendees: [
    { email: "user@example.com", name: null, self: true, response: "accepted", optional: false, organizer: false },
    { email: "maya.okafor@example.com", name: "Maya Okafor", self: false, response: "accepted", optional: false, organizer: true }
  ],
  conferenceUrl: "https://meet.example.com/made-up-ledger",
  link: null,
  updatedAt: null
}
/** The meeting as calendar.events shows it. */
const SHOWN = {
  accountId: GOOGLE_ACCOUNT,
  eventId: MEETING.eventId,
  title: MEETING.title,
  startsAt: MEETING.startsAt,
  endsAt: MEETING.endsAt
}

/** An event the test's connection heard, and how long after the wake. */
interface Heard {
  event: EventName
  at: number
}

/**
 * A whole core that holds the keys of speech-to-text, with the brief and the cue on, whose calendar a read that ended well as the
 * Mac woke stored with the meeting, and that has been told the Mac woke. `heard` is every calendar.changed and session.state it sent.
 */
async function wokenCore() {
  const clock = new FakeClock(WOKE)
  const stt = new ScriptedStt()
  const testCore = await ownTestCore({ clock, stt, secrets: memorySecrets(STT_KEYS) })
  const { client } = testCore
  const heard: Heard[] = []
  for (const event of HEARD) client.on(event, () => void heard.push({ event, at: clock.now() - WOKE }))
  await client.subscribe(HEARD)
  // Before any row is written: a change of a setting while both switches are off erases every row.
  await client.call("settings.update", { changes: { "meeting.brief": true, "meeting.cue": true } })
  const db = ownConnection(testCore)
  insertAccount(db, { id: GOOGLE_ACCOUNT, source: "google", label: "google", config: {}, status: "connected", createdAt: isoTime(WOKE) })
  const window = { from: isoTime(WOKE - 1_800_000), to: isoTime(WOKE + 64_800_000) }
  replaceCalendarWindow(db, GOOGLE_ACCOUNT, { ...window, rows: [MEETING], leftOut: [], at: isoTime(WOKE) })
  saveCalendarRead(db, GOOGLE_ACCOUNT, { at: isoTime(WOKE), error: null, limitedUntil: null })
  await client.call("system.resumed", {})
  return { ...testCore, heard, stt, db }
}

/** Moves the core's clock to `ms` after the wake; by the answer that follows, the client has heard whatever the core sent until then. */
async function at({ client, platform }: TestCore, ms: number): Promise<void> {
  platform.clock.advance(WOKE + ms - platform.clock.now())
  await client.call("health", {})
}

describe("the cue of a meeting on the calendar, in a core", () => {
  test("tells windows as it shows and as it goes, on the core's own clock and at no other moment of the hour, and never starts listening", async () => {
    const testCore = await wokenCore()
    const { client, heard, stt, platform } = testCore

    await at(testCore, 59_999)
    expect(heard).toEqual([])
    await at(testCore, 60_000)
    expect(heard).toEqual([{ event: "calendar.changed", at: 60_000 }])
    expect(await client.call("calendar.events", {})).toEqual({ cue: SHOWN, match: null, candidates: [] })
    await at(testCore, 719_999)
    expect(heard).toHaveLength(1)
    await at(testCore, 720_000)
    expect(await client.call("calendar.events", {})).toEqual({ cue: null, match: null, candidates: [] })
    await at(testCore, HOUR)

    expect(heard).toEqual([
      { event: "calendar.changed", at: 60_000 },
      { event: "calendar.changed", at: 720_000 }
    ])
    expect(await client.call("session.get", {})).toEqual({ state: "idle", meetingId: null })
    expect(await client.call("meetings.list", {})).toEqual({ meetings: [] })
    expect(stt.streams).toEqual([])
    platform.logger.assertNoContent([MEETING.title, MEETING.eventId, "Maya Okafor", "maya.okafor", "user@example.com", "meet.example.com"])
  })

  test("turned off while it shows, tells windows at once, keeps the calendar's rows for the brief and times nothing more of the cue", async () => {
    const testCore = await wokenCore()
    const { client, heard, db } = testCore
    await at(testCore, 60_000)
    await at(testCore, 300_000)

    await client.call("settings.update", { changes: { "meeting.cue": false } })

    expect(heard).toEqual([
      { event: "calendar.changed", at: 60_000 },
      { event: "calendar.changed", at: 300_000 }
    ])
    expect(await client.call("calendar.events", {})).toEqual({ cue: null, match: null, candidates: [] })
    expect(readCalendarEvents(db, { from: MEETING.startsAt, to: MEETING.endsAt })).toMatchObject([{ eventId: MEETING.eventId }])
    await at(testCore, 720_000)
    await at(testCore, HOUR)
    expect(heard).toHaveLength(2)
  })
})
