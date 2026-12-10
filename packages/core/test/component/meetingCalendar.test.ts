import type { EventName } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { FAST_PROMPT } from "../../src/answer/prompts/fast"
import { isoTime } from "../../src/ingest/encoding"
import { entityIdOf } from "../../src/ledger/ids"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import {
  insertAccount,
  insertManagedAccount,
  readAnswer,
  readCalendarEvents,
  replaceCalendarWindow,
  saveCalendarRead,
  subjectFacts,
  type CalendarRow,
  type SourceAccount
} from "../../src/store/index"
import { FakeClock, ScriptedStt, type TempHome, type TestCore } from "../../src/testing/index"
import { ownTempHome } from "../platform/support"
import { clockAfter, ownTestCore, SMALL_WORKSPACE, STT_KEYS } from "../server/support"
import { ownConnection, settled, stopped, until } from "./support"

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
async function wokenCore(temp?: TempHome) {
  const clock = new FakeClock(WOKE)
  const stt = new ScriptedStt()
  const testCore = await ownTestCore({ clock, stt, secrets: memorySecrets(STT_KEYS) }, temp)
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

  test("is timed by what the store holds as a core starts: one started on the folder tells windows as it shows, though nothing is asked of it", async () => {
    const temp = ownTempHome()
    const first = await wokenCore(temp)
    await stopped(first)
    const second = await ownTestCore({ clock: first.platform.clock }, temp)
    const heard: number[] = []
    second.client.on("calendar.changed", () => void heard.push(second.platform.clock.now() - WOKE))
    await second.client.subscribe(["calendar.changed"])

    await at(second, 59_999)
    expect(heard).toEqual([])
    await at(second, 60_000)

    expect(heard).toEqual([60_000])
  })

  test("lets go of its timer as the core stops: nothing of the cue runs on the closed store in the hour after", async () => {
    const testCore = await wokenCore()
    const { platform } = testCore
    await stopped(testCore)
    const before = platform.logger.records.length

    platform.clock.advance(HOUR)

    expect(platform.logger.records.slice(before).filter(({ scope }) => scope === "calendar")).toEqual([])
  })
})

describe("the match of a meeting in session, in a core", () => {
  test("is told to windows as the meeting starts with its cue clicked and as it ends, and at no other moment of the hour", async () => {
    const testCore = await wokenCore()
    const { client, heard } = testCore
    await at(testCore, 60_000)
    await at(testCore, 120_000)

    await client.call("session.start", { source: "transcript", event: { accountId: GOOGLE_ACCOUNT, eventId: MEETING.eventId } })
    const started = await client.call("calendar.events", {})
    await at(testCore, 180_000)
    await client.call("session.finish", {})
    const ended = await client.call("calendar.events", {})
    await at(testCore, HOUR)

    expect(started).toEqual({ cue: null, match: SHOWN, candidates: [] })
    expect(ended).toEqual({ cue: null, match: null, candidates: [] })
    expect(heard.filter(({ event }) => event === "calendar.changed")).toEqual([
      { event: "calendar.changed", at: 60_000 },
      { event: "calendar.changed", at: 120_000 },
      { event: "calendar.changed", at: 180_000 }
    ])
  })
})

describe("the brief of a meeting matched to its calendar event, in a core", () => {
  const KEY = "made-up-openai-key-0123456789"
  // Its words are in the workspace and its answer is not: the search finds chunks, and only the model can say they do not answer.
  const QUESTION = "What is the budget for the billing migration?"
  const TICKET = { accountId: "fixture-small", source: "linear", objectId: "issue:ENG-101" }
  // Two of the small workspace's people, whose names the brief gives as the key terms name them, and an event named after its ticket.
  const REVIEW: CalendarRow = {
    ...MEETING,
    eventId: "evt-made-up-eng-101-review",
    title: "ENG-101 review",
    attendees: [
      { email: "ines@tallybrook.example", name: null, self: true, response: "accepted", optional: false, organizer: true },
      { email: "jonas@tallybrook.example", name: null, self: false, response: "needsAction", optional: false, organizer: false }
    ]
  }

  /**
   * A whole core on the small workspace, the brief and the cue on, the review read well, a meeting in session started with its cue, and
   * `ended`, every answer it told the end of. A `managed` Google account is one a client may remove; nothing here asks for its read.
   */
  async function briefedCore({ managed = false }: { managed?: boolean } = {}) {
    const testCore = await ownTestCore({
      devMethods: true,
      clock: clockAfter(SMALL_WORKSPACE),
      secrets: memorySecrets({ "openai.apiKey": KEY })
    })
    const { client, platform, providers } = testCore
    const ended = new Set<string>()
    client.on("answer.done", ({ answerId }) => void ended.add(answerId))
    await client.subscribe(["answer.done"])
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    // Before any row is written: a change of a setting while both switches are off erases every row.
    await client.call("settings.update", { changes: { "meeting.brief": true, "meeting.cue": true } })
    const db = ownConnection(testCore)
    const now = platform.clock.now()
    const review = { ...REVIEW, startsAt: isoTime(now + 60_000), endsAt: isoTime(now + 1_860_000) }
    const google: SourceAccount = {
      id: GOOGLE_ACCOUNT,
      source: "google",
      label: "google",
      config: {},
      status: "connected",
      createdAt: isoTime(now)
    }
    if (managed) insertManagedAccount(db, google)
    else insertAccount(db, google)
    const window = { from: isoTime(now - 1_800_000), to: isoTime(now + 64_800_000) }
    replaceCalendarWindow(db, GOOGLE_ACCOUNT, { ...window, rows: [review], leftOut: [], at: isoTime(now) })
    saveCalendarRead(db, GOOGLE_ACCOUNT, { at: isoTime(now), error: null, limitedUntil: null })
    const event = { accountId: GOOGLE_ACCOUNT, eventId: review.eventId }
    const { meetingId } = await client.call("session.start", { source: "transcript", event })
    providers.openai.replyAlways(["NOT_RECORDED\n"])
    const shown = { ...event, title: review.title, startsAt: review.startsAt, endsAt: review.endsAt }
    return { ...testCore, db, ended, meetingId, shown }
  }

  /** Asks a question, in the meeting when one is named, and gives the one request the answer model was sent for it once it ended. */
  async function sentFor(core: Awaited<ReturnType<typeof briefedCore>>, meetingId?: string): Promise<LlmRequest> {
    const before = core.providers.openai.requests.length
    const { answerId } = await core.client.call(
      "answer.ask",
      meetingId === undefined ? { question: QUESTION } : { question: QUESTION, meetingId }
    )
    await until(core, () => core.ended.has(answerId))
    const sent = core.providers.openai.requests.slice(before).filter((request) => request.system === FAST_PROMPT.instructions)
    const [request] = sent
    if (request === undefined || sent.length > 1) throw new Error(`the answer model was sent ${sent.length} requests for the question`)
    return request
  }

  test("goes to the answer model with a question asked in the meeting, holds no value of the fact timeline, and is held back once its switch is off", async () => {
    const core = await briefedCore()
    const { client, db, meetingId, shown, platform } = core
    const values = subjectFacts(db, entityIdOf(TICKET))
      .map(({ valueText }) => valueText)
      .filter((value) => value !== "")

    const inMeeting = await sentFor(core, meetingId)
    const elsewhere = await sentFor(core)
    await client.call("settings.update", { changes: { "meeting.brief": false } })
    const events = await client.call("calendar.events", {})
    const briefOff = await sentFor(core, meetingId)

    expect(values).toEqual(expect.arrayContaining(["Theo Brandt", "In Review"]))
    const brief = inMeeting.cachedContext ?? ""
    expect(brief).toContain("<brief>")
    expect(brief).toContain("ENG-101")
    expect(brief).toContain("Ines Calder")
    for (const value of values) expect(brief).not.toContain(value)
    expect(elsewhere.cachedContext ?? "").not.toContain("<brief>")
    // The cue is still on, so the rows are kept and the meeting stays matched: the switch alone keeps the brief back.
    expect(readCalendarEvents(db, { from: shown.startsAt, to: shown.endsAt })).toMatchObject([{ eventId: shown.eventId }])
    expect(events).toEqual({ cue: null, match: shown, candidates: [] })
    expect(briefOff.cachedContext ?? "").not.toContain("<brief>")
    platform.logger.assertNoContent([REVIEW.title, REVIEW.eventId, "Ines Calder", "Jonas Reiter", "ines@tallybrook", "jonas@tallybrook"])
  })

  test("takes what an answer said whose model was sent it away with the Google account its event came from, once that account is removed", async () => {
    const core = await briefedCore({ managed: true })
    const { client, db, meetingId, providers } = core
    const line = "The plan is to migrate billing to the new ledger service [E1]"
    providers.openai.replyAlways([`${line}\n`])
    const { answerId } = await client.call("answer.ask", { question: QUESTION, meetingId })
    await until(core, () => core.ended.has(answerId))
    const answered = readAnswer(db, answerId)

    await client.call("sources.remove", { accountId: GOOGLE_ACCOUNT })
    const gone = (): boolean => db.get("SELECT 1 AS held FROM source_account WHERE id = ?", GOOGLE_ACCOUNT) === undefined
    // In a meeting the background work rests between two jobs: each step of the removal comes a rest after the one before.
    for (let rests = 0; !gone() && rests < 10; rests++) {
      core.platform.clock.advance(MEETING_REST_MS)
      await settled(core)
    }

    const [sent] = providers.openai.requests.filter((request) => request.system === FAST_PROMPT.instructions)
    expect(gone()).toBe(true)
    expect(sent?.cachedContext ?? "").toContain("<brief>")
    expect(answered).toMatchObject({ state: "cited", text: line })
    expect(readAnswer(db, answerId)).toMatchObject({ state: "cited", text: null })
  })
})
