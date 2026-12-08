import { describe, expect, test } from "vitest"
import { z } from "zod"
import { RateLimitedError, SchemaDriftError } from "../../../src/connectors/errors"
import {
  calendarWindow,
  MOST_PAGES,
  PAGE_SIZE,
  readCalendarWindow,
  TooManyEventsError,
  WINDOW_AFTER_MS,
  WINDOW_BEFORE_MS,
  type CalendarReading
} from "../../../src/connectors/google/calendar"
import { createMcpClient } from "../../../src/connectors/google/mcp"
import { GOOGLE_HOSTS, GOOGLE_RATE_PROFILE } from "../../../src/connectors/google/token"
import { allowSource } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { FakeClock, MemoryLogger, RecordedHttp, type RecordedResponse } from "../../../src/testing/index"

// Google's answers here are written from its reference as of 2026-12-06, not recorded with a token: the output its calendar
// server's `tools/list` publishes for `list_events`, pages of events with the token of the next, an event's `start` and `end`
// each a `date` or a `dateTime`. A page with no `events` is how Google's JSON writes an empty list, unverified on this server.
// Made up: the tokens, the events, the people, every address and every word put where Google writes its own.

/** Where the clock of every test stands. */
const NOW = Date.parse("2026-12-07T15:00:00.000Z")
/** A signal nothing aborts. */
const NEVER = new AbortController().signal
const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1"
/** The window every read here asks for: from 2026-12-07T14:30:00.000Z to 2026-12-08T09:00:00.000Z. */
const WINDOW = calendarWindow(NOW)
/** What a read asks `list_events` for the window, in the form the tool takes. */
const WINDOW_ARGUMENTS = {
  calendarId: "primary",
  startTime: "2026-12-07T14:30:00",
  endTime: "2026-12-08T09:00:00",
  timeZone: "UTC",
  orderBy: "startTime",
  eventType: ["DEFAULT"],
  pageSize: 250
}
/** The calendar's own user, as an event's attendee. */
const USER = { email: "user@example.com", responseStatus: "accepted", self: true }
const MAYA = { email: "maya.okafor@example.com", displayName: "Maya Okafor", responseStatus: "accepted", organizer: true }
/** A room, as Google lists one among an event's attendees. */
const ROOM = { email: "made-up-room-4@resource.example.com", displayName: "Room 4", responseStatus: "accepted", resource: true }
/** The user as a row keeps them. */
const USER_ROW = { email: "user@example.com", name: null, self: true, response: "accepted", optional: false, organizer: false }
const callSchema = z.object({ params: z.object({ arguments: z.record(z.string(), z.unknown()) }) })

/** What a read of the window came to. */
interface Read {
  /** What it gave; null when it failed. */
  reading: CalendarReading | null
  /** What it failed with; undefined when it did not. */
  failure: unknown
  /** The arguments of each call it made, in order. */
  asked: Array<Record<string, unknown>>
}

/** A time as Google writes it in an event's `start` or `end`. */
function at(dateTime: string): Record<string, string> {
  return { dateTime, timeZone: "UTC" }
}

/** A day, as Google writes the `start` and `end` of an event that lasts all day. */
function day(date: string): Record<string, string> {
  return { date }
}

/** A meeting in the window that a brief can use, Maya Okafor's with the user, with `members` in place of its own. */
function meeting(id: string, members: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status: "confirmed",
    summary: "Made-up ledger review",
    start: at("2026-12-07T16:00:00Z"),
    end: at("2026-12-07T16:30:00Z"),
    attendees: [MAYA, USER],
    ...members
  }
}

/** The replies to a read's calls: each the page `list_events` gives, as the answer to the request of its turn. */
function pages(...contents: unknown[]): RecordedResponse[] {
  return contents.map((content, index) => ({
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: content, isError: false, resultType: "complete" } })
  }))
}

/** Reads the window through a client of Google's calendar server, with `replies` played back to its calls in order. */
async function readOf(replies: RecordedResponse[]): Promise<Read> {
  const allowList = createAllowList()
  allowSource(allowList, { hosts: GOOGLE_HOSTS, rateProfile: GOOGLE_RATE_PROFILE }, undefined)
  const clock = new FakeClock(NOW)
  const exchanges = replies.map((response) => ({ request: { method: "POST", url: CALENDAR_URL }, response }))
  const http = new RecordedHttp(exchanges, { allowList, clock, logger: new MemoryLogger() })
  const token = (): Promise<string> => Promise.resolve("made-up-access-token")
  const client = createMcpClient({ http, clock }, { url: CALENDAR_URL, version: "0.1.0", token, renew: token })
  const ended = await readCalendarWindow(client, WINDOW, NEVER).then(
    (reading) => ({ reading, failure: undefined }),
    (failure: unknown) => ({ reading: null, failure })
  )
  const asked = http.requests.map(({ body }) => callSchema.parse(JSON.parse(body)).params.arguments)
  return { ...ended, asked }
}

/** The ids of the events a read kept, in order. */
function keptOf({ reading }: Read): string[] | undefined {
  return reading?.events.map(({ eventId }) => eventId)
}

describe("the calendar's window", () => {
  test("runs from 1,800,000 ms before now to 64,800,000 ms after it, each end in the form every stored time has", () => {
    expect(WINDOW_BEFORE_MS).toBe(1_800_000)
    expect(WINDOW_AFTER_MS).toBe(64_800_000)
    expect(calendarWindow(NOW)).toStrictEqual({ from: "2026-12-07T14:30:00.000Z", to: "2026-12-08T09:00:00.000Z" })
    expect(calendarWindow(NOW + 1)).toStrictEqual({ from: "2026-12-07T14:30:00.001Z", to: "2026-12-08T09:00:00.001Z" })
  })
})

describe("a read of the window", () => {
  test("asks list_events for the primary calendar's regular events in the window, by start, as UTC wall time, 250 a page", async () => {
    const read = await readOf(pages({ events: [meeting("made-up-planning")] }))

    expect(PAGE_SIZE).toBe(250)
    expect(read.asked).toStrictEqual([WINDOW_ARGUMENTS])
    expect(read.reading?.window).toStrictEqual(WINDOW)
    expect(read.reading?.pages).toBe(1)
    expect(keptOf(read)).toStrictEqual(["made-up-planning"])
  })

  test("reads two pages as one, asking for the second with the first's token", async () => {
    const read = await readOf(
      pages({ events: [meeting("made-up-planning")], nextPageToken: "made-up-page-2" }, { events: [meeting("made-up-retro")] })
    )

    expect(read.asked).toStrictEqual([WINDOW_ARGUMENTS, { ...WINDOW_ARGUMENTS, pageToken: "made-up-page-2" }])
    expect(keptOf(read)).toStrictEqual(["made-up-planning", "made-up-retro"])
    expect(read.reading?.pages).toBe(2)
  })

  test("reads four pages, and fails whole without asking for it where a fifth would be needed", async () => {
    const four = (last: Record<string, unknown>): RecordedResponse[] =>
      pages(
        { events: [meeting("made-up-1")], nextPageToken: "made-up-page-2" },
        { events: [meeting("made-up-2")], nextPageToken: "made-up-page-3" },
        { events: [meeting("made-up-3")], nextPageToken: "made-up-page-4" },
        { events: [meeting("made-up-4")], ...last }
      )

    const whole = await readOf(four({}))
    const more = await readOf(four({ nextPageToken: "made-up-page-5" }))

    expect(MOST_PAGES).toBe(4)
    expect(keptOf(whole)).toStrictEqual(["made-up-1", "made-up-2", "made-up-3", "made-up-4"])
    expect(whole.reading?.pages).toBe(4)
    expect(more.reading).toBeNull()
    expect(more.failure).toBeInstanceOf(TooManyEventsError)
    expect(more.failure).toMatchObject({ code: "too_many_events" })
    expect(more.asked.map(({ pageToken }) => pageToken)).toStrictEqual([undefined, "made-up-page-2", "made-up-page-3", "made-up-page-4"])
  })

  test("reads a page that names no events, as Google leaves out an empty list, as nothing in the window", async () => {
    const read = await readOf(pages({ timeZone: "UTC" }))

    expect(read.reading?.events).toStrictEqual([])
    expect(read.reading?.leftOut).toStrictEqual([])
    expect(read.reading?.pages).toBe(1)
  })

  test("fails with a call's failure on any page, giving none of the pages before it", async () => {
    const read = await readOf([...pages({ events: [meeting("made-up-planning")], nextPageToken: "made-up-page-2" }), { status: 429 }])

    expect(read.reading).toBeNull()
    expect(read.failure).toBeInstanceOf(RateLimitedError)
    expect(read.asked).toHaveLength(2)
  })

  test("fails, giving nothing and asking for no further page, where one event or the page is out of shape", async () => {
    const contents = [
      { events: [meeting("made-up-planning"), meeting("made-up-retro", { summary: 42 })], nextPageToken: "made-up-page-2" },
      { events: [{ status: "confirmed", start: at("2026-12-07T16:00:00Z"), end: at("2026-12-07T16:30:00Z") }] },
      { events: [meeting("")] },
      { events: [meeting("made-up-planning", { attendees: [MAYA, { ...USER, email: 7 }] })] },
      { events: [meeting("made-up-planning", { start: "2026-12-07T16:00:00Z" })] },
      { events: ["made-up-planning"] },
      { events: "made-up-planning" },
      { events: [meeting("made-up-planning")], nextPageToken: "" }
    ]

    const ends: unknown[] = []
    for (const content of contents) {
      const { reading, failure, asked } = await readOf(pages(content))
      ends.push([reading, failure instanceof SchemaDriftError ? failure.path : failure, asked.length])
    }

    expect(ends).toStrictEqual([
      [null, "events.1.summary", 1],
      [null, "events.0.id", 1],
      [null, "events.0.id", 1],
      [null, "events.0.attendees.1.email", 1],
      [null, "events.0.start", 1],
      [null, "events.0", 1],
      [null, "events", 1],
      [null, "nextPageToken", 1]
    ])
  })
})

describe("what a read keeps out", () => {
  test("is counted by the first rule it breaks, in order, and names the events whose rows go", async () => {
    const declined = { ...USER, responseStatus: "declined" }
    const video = (uri: string): Record<string, unknown> => ({ conferenceData: { videoEntryPoint: { uri } } })
    const events = [
      meeting("made-up-cancelled", { status: "cancelled" }),
      meeting("made-up-cancelled-day", { status: "cancelled", start: day("2026-12-07"), end: day("2026-12-08") }),
      meeting("made-up-holiday", { start: day("2026-12-07"), end: day("2026-12-08") }),
      meeting("made-up-undated", { start: undefined, end: undefined }),
      meeting("made-up-weekly-day", { start: day("2026-12-07"), end: day("2026-12-08"), recurrence: ["RRULE:FREQ=WEEKLY"] }),
      meeting("made-up-weekly", { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"] }),
      meeting("made-up-weekly-unzoned", { recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"], start: at("2026-12-07T16:00:00") }),
      // A time with no zone, which Date.parse would read in this Mac's own.
      meeting("made-up-unzoned", { start: at("2026-12-07T16:00:00") }),
      // A day November lacks, which Date.parse would read as the first of December.
      meeting("made-up-no-such-day", { start: at("2026-11-31T16:00:00Z") }),
      meeting("made-up-unreadable", { end: at("half past four") }),
      meeting("made-up-half-dated", { end: day("2026-12-08") }),
      meeting("made-up-instant", { end: at("2026-12-07T16:00:00Z") }),
      meeting("made-up-backwards", { end: at("2026-12-07T15:59:59Z") }),
      // An end past the last year a stored time can be written in, and a start, in UTC, before the first.
      meeting("made-up-endless", { end: at("9999-12-31T23:30:00-05:00") }),
      meeting("made-up-ageless", { start: at("0000-01-01T00:30:00+01:00") }),
      meeting("made-up-earlier", { start: at("2026-12-07T14:00:00Z"), end: at("2026-12-07T14:30:00Z") }),
      meeting("made-up-tomorrow", { start: at("2026-12-08T09:00:00Z"), end: at("2026-12-08T09:30:00Z") }),
      meeting("made-up-earlier-declined", {
        start: at("2026-12-07T14:00:00Z"),
        end: at("2026-12-07T14:30:00Z"),
        attendees: [MAYA, declined]
      }),
      meeting("made-up-declined", { attendees: [MAYA, declined] }),
      // Declined by another, not by the user.
      meeting("made-up-declined-by-maya", { attendees: [{ ...MAYA, responseStatus: "declined" }, USER] }),
      meeting("made-up-focus", { attendees: undefined }),
      meeting("made-up-focus-listed", { attendees: [] }),
      meeting("made-up-focus-dial-in", { attendees: undefined, ...video("sip:made-up-focus@example.com") }),
      meeting("made-up-focus-call", { attendees: undefined, ...video("https://meet.example.com/made-up-focus") }),
      meeting("made-up-planning")
    ]

    const read = await readOf(pages({ events }))

    expect(read.reading?.skipped).toStrictEqual({
      cancelled: 2,
      all_day: 3,
      series: 2,
      unplaced: 8,
      outside: 3,
      declined: 1,
      own_block: 3
    })
    expect(read.reading?.leftOut).toStrictEqual([
      "made-up-cancelled",
      "made-up-cancelled-day",
      "made-up-holiday",
      "made-up-undated",
      "made-up-weekly-day",
      "made-up-weekly",
      "made-up-weekly-unzoned",
      "made-up-declined",
      "made-up-focus",
      "made-up-focus-listed",
      "made-up-focus-dial-in"
    ])
    expect(keptOf(read)).toStrictEqual(["made-up-declined-by-maya", "made-up-focus-call", "made-up-planning"])
  })

  test("is no event under way since before the window or overlapping it by a millisecond; one that only touches it is", async () => {
    const events = [
      meeting("made-up-under-way", { start: at("2026-12-07T12:30:00Z"), end: at("2026-12-07T14:45:00Z") }),
      meeting("made-up-ended", { start: at("2026-12-07T14:00:00Z"), end: at("2026-12-07T14:30:00Z") }),
      meeting("made-up-ending", { start: at("2026-12-07T14:00:00Z"), end: at("2026-12-07T14:30:00.001Z") }),
      meeting("made-up-last", { start: at("2026-12-08T08:59:59.999Z"), end: at("2026-12-08T09:30:00Z") }),
      meeting("made-up-too-late", { start: at("2026-12-08T09:00:00Z"), end: at("2026-12-08T09:30:00Z") })
    ]

    const read = await readOf(pages({ events }))

    expect(keptOf(read)).toStrictEqual(["made-up-under-way", "made-up-ending", "made-up-last"])
    expect(read.reading?.skipped.outside).toBe(2)
    expect(read.reading?.leftOut).toStrictEqual([])
  })

  test("is the room of a meeting the user booked alone, not the meeting", async () => {
    const read = await readOf(pages({ events: [meeting("made-up-booked", { attendees: [USER, ROOM] })] }))

    expect(read.reading?.events.map(({ attendees }) => attendees)).toStrictEqual([[USER_ROW]])
  })
})

describe("a kept event", () => {
  test("is read into a row: plain text, people by their lower-cased address without rooms, and what Google sends of the rest", async () => {
    const invitation = {
      id: "made-up-review",
      status: "tentative",
      summary: "Ledger review",
      description: 'Agenda: <b>the rollback</b><br>Notes: <a href="https://docs.tallybrook.test/ledger">the plan</a>',
      start: at("2026-12-07T16:00:00Z"),
      end: at("2026-12-07T17:00:00Z"),
      organizer: { email: "Maya.Okafor@Example.com", displayName: "Maya Okafor" },
      attendees: [
        { ...MAYA, email: "Maya.Okafor@Example.com" },
        { ...USER, responseStatus: "tentative" },
        { email: "dev.lindqvist@example.com", responseStatus: "needsAction", optionalAttendee: true },
        { email: "sam.reyes@example.com", responseStatus: "made-up-answer" },
        { email: "noor.haddad@example.com" },
        ROOM,
        { displayName: "Made-up guest with no address", responseStatus: "accepted" },
        { email: "", displayName: "Made-up guest with an empty address" }
      ],
      conferenceData: { videoEntryPoint: { uri: "https://meet.example.com/made-up-review" } },
      htmlLink: "https://calendar.example.com/event?eid=made-up-review",
      updated: "2026-12-06T09:15:42.123Z"
    }
    const bare = {
      id: "made-up-bare",
      start: at("2026-12-07T18:00:00Z"),
      end: at("2026-12-07T18:30:00Z"),
      organizer: { displayName: "Made-up team calendar", self: true },
      attendees: [USER],
      updated: "made-up yesterday"
    }

    const read = await readOf(pages({ events: [invitation, bare] }))

    expect(read.reading?.events).toStrictEqual([
      {
        eventId: "made-up-review",
        startsAt: "2026-12-07T16:00:00.000Z",
        endsAt: "2026-12-07T17:00:00.000Z",
        title: "Ledger review",
        description: "Agenda: the rollback\nNotes: the plan (https://docs.tallybrook.test/ledger)",
        organizer: { email: "maya.okafor@example.com", name: "Maya Okafor", self: false },
        attendees: [
          { email: "maya.okafor@example.com", name: "Maya Okafor", self: false, response: "accepted", optional: false, organizer: true },
          { ...USER_ROW, response: "tentative" },
          { email: "dev.lindqvist@example.com", name: null, self: false, response: "needsAction", optional: true, organizer: false },
          { email: "sam.reyes@example.com", name: null, self: false, response: "needsAction", optional: false, organizer: false },
          { email: "noor.haddad@example.com", name: null, self: false, response: "needsAction", optional: false, organizer: false }
        ],
        conferenceUrl: "https://meet.example.com/made-up-review",
        link: "https://calendar.example.com/event?eid=made-up-review",
        updatedAt: "2026-12-06T09:15:42.123Z"
      },
      {
        eventId: "made-up-bare",
        startsAt: "2026-12-07T18:00:00.000Z",
        endsAt: "2026-12-07T18:30:00.000Z",
        title: "",
        description: "",
        organizer: null,
        attendees: [USER_ROW],
        conferenceUrl: null,
        link: null,
        updatedAt: null
      }
    ])
  })

  test("keeps a time written with an offset as the same moment in UTC", async () => {
    const read = await readOf(
      pages({ events: [meeting("made-up-east", { start: at("2026-12-07T10:00:00-05:00"), end: at("2026-12-07T11:30:00-05:00") })] })
    )

    expect(read.reading?.events.map(({ startsAt, endsAt }) => [startsAt, endsAt])).toStrictEqual([
      ["2026-12-07T15:00:00.000Z", "2026-12-07T16:30:00.000Z"]
    ])
  })

  test("is joined at its video entry point, else at the address Google deprecated, and keeps no address but http or https", async () => {
    const video = (uri: string): Record<string, unknown> => ({ conferenceData: { videoEntryPoint: { uri } } })
    const events = [
      meeting("made-up-both", {
        ...video("https://meet.example.com/made-up-new"),
        conferenceUrl: "https://meet.example.com/made-up-old",
        htmlLink: "http://calendar.example.com/event?eid=made-up-both"
      }),
      meeting("made-up-deprecated", { conferenceUrl: "http://meet.example.com/made-up-old" }),
      meeting("made-up-dial-in", { ...video("sip:made-up-room@example.com"), conferenceUrl: "https://meet.example.com/made-up-old" }),
      meeting("made-up-script", { ...video("javascript:alert(1)"), htmlLink: "javascript:alert(1)" }),
      meeting("made-up-relative", { conferenceUrl: "meet/made-up", htmlLink: "/calendar/event?eid=made-up-relative" })
    ]

    const read = await readOf(pages({ events }))

    expect(read.reading?.events.map(({ conferenceUrl, link }) => [conferenceUrl, link])).toStrictEqual([
      ["https://meet.example.com/made-up-new", "http://calendar.example.com/event?eid=made-up-both"],
      ["http://meet.example.com/made-up-old", null],
      ["https://meet.example.com/made-up-old", null],
      [null, null],
      [null, null]
    ])
  })
})
