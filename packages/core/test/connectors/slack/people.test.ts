import { describe, expect, test } from "vitest"
import { cursorSchema, type Batch, type Cursor, type SourceEvent } from "../../../src/connectors/contract"
import { personEvent } from "../../../src/connectors/slack/mapping"
import { syncPeople, type PeopleSeams } from "../../../src/connectors/slack/people"
import { userSchema } from "../../../src/connectors/slack/schemas"
import type { RecordedExchange, RecordedResponse, TestPlatform } from "../../../src/testing/index"
import { API, askedOf, clientOf, failureOf, get, json, NEVER, platformOn, wordOf } from "./scripted"

// Slack's replies here are written from its reference as it stood on 2026-12-06, not recorded: the page of users.list (its
// reply, its paging and its errors) and the guide to paging, whose Slackbot is copied. Made up: the people of the workspace
// at tallybrook.slack.com, read in runs whose window ends at noon on 2024-12-06 or later.

/** The window's end of a run that starts where every test's clock stands, and the second 5,000 ms before it. */
const END = "2024-12-06T12:00:00.000Z"
const TOP_SECOND = 1733486395
/** The same a minute on, and a day on. */
const A_MINUTE_ON = "2024-12-06T12:01:00.000Z"
const A_DAY_ON = "2024-12-07T12:00:00.000Z"

const MAYA = "U0123ABCD"
const JONAS = "U0789IJKL"
const TALLYBOT = "U0246MNOP"

/** Maya Okafor as users.list writes a member, after the example on its page. */
const MAYA_MEMBER = {
  id: MAYA,
  team_id: "T0123ABCD",
  name: "mokafor",
  deleted: false,
  color: "9f69e7",
  real_name: "Maya Okafor",
  tz: "Europe/London",
  tz_label: "Greenwich Mean Time",
  tz_offset: 0,
  profile: {
    avatar_hash: "ge3b51ca72de",
    real_name: "Maya Okafor",
    display_name: "Maya Okafor",
    real_name_normalized: "Maya Okafor",
    display_name_normalized: "Maya Okafor",
    team: "T0123ABCD"
  },
  is_admin: true,
  is_owner: false,
  is_primary_owner: false,
  is_restricted: false,
  is_ultra_restricted: false,
  is_bot: false,
  updated: 1733400000,
  is_app_user: false,
  has_2fa: false
}
/** Jonas Linde, shown as Jonas. */
const JONAS_MEMBER = {
  ...MAYA_MEMBER,
  id: JONAS,
  name: "jlinde",
  real_name: "Jonas Linde",
  profile: { real_name: "Jonas Linde", display_name: "Jonas", real_name_normalized: "Jonas Linde", display_name_normalized: "Jonas" },
  is_admin: false,
  updated: 1733200000
}
/** Theo Brandt, whose account was deactivated: Slack lists such a member, marked deleted. */
const THEO_MEMBER = {
  ...MAYA_MEMBER,
  id: "W0456EFGH",
  name: "tbrandt",
  deleted: true,
  real_name: "Theo Brandt",
  profile: { real_name: "Theo Brandt", display_name: "", real_name_normalized: "Theo Brandt", display_name_normalized: "" },
  is_admin: false,
  updated: 1733300000
}
/** An app's bot user, which Slack marks as a bot. */
const TALLYBOT_MEMBER = {
  ...MAYA_MEMBER,
  id: TALLYBOT,
  name: "tallybot",
  real_name: "Tallybot",
  profile: { real_name: "Tallybot", display_name: "", bot_id: "B0123ABCD", api_app_id: "A0123ABCD", always_active: true },
  is_admin: false,
  is_bot: true,
  updated: 1733100000
}
/** Slackbot, as Slack's guide to paging shows it: updated at nought, and not marked as a bot. */
const SLACKBOT_MEMBER = {
  id: "USLACKBOT",
  team_id: "T0123ABC456",
  name: "slackbot",
  deleted: false,
  color: "757575",
  real_name: "slackbot",
  tz: null,
  tz_label: "Pacific Daylight Time",
  tz_offset: -25200,
  profile: {
    first_name: "slackbot",
    last_name: "",
    image_24: "https://a.slack-edge.com...png",
    image_32: "https://a.slack-edge.com...png",
    image_48: "https://a.slack-edge.com...png",
    image_72: "https://a.slack-edge.com...png",
    image_192: "https://a.slack-edge.com...png",
    image_512: "https://a.slack-edge.com...png",
    avatar_hash: "sv1444671949",
    always_active: true,
    real_name: "slackbot",
    real_name_normalized: "slackbot",
    fields: null
  },
  is_admin: false,
  is_owner: false,
  is_primary_owner: false,
  is_restricted: false,
  is_ultra_restricted: false,
  is_bot: false,
  updated: 0
}

/** Slack's cursor of the page after Jonas, of the form its example has, and as a request sends it. */
const AFTER_JONAS = "dXNlcjpVMDc4OUlKS0w="
const AFTER_JONAS_SENT = "dXNlcjpVMDc4OUlKS0w%3D"
/** The first two pages of everyone, two people a page. */
const FIRST_PAGE = "users.list?limit=2"
const SECOND_PAGE = `users.list?limit=2&cursor=${AFTER_JONAS_SENT}`

/** A page of users.list: its members, and the cursor of the next page, which is empty on the last. */
function page(members: readonly unknown[], next = ""): RecordedResponse {
  return json({ ok: true, members, cache_ts: 1733486400, response_metadata: { next_cursor: next } })
}

/** The event a read yields of a member as Slack wrote it. */
function personOf(written: unknown, via: SourceEvent["via"]): SourceEvent {
  return personEvent(userSchema.parse(written), via)
}

/** A cursor as the store hands it back: the JSON it was written as, read again. */
function stored(cursor: Cursor | null): Cursor | null {
  return cursor === null ? null : cursorSchema.parse(JSON.parse(JSON.stringify(cursor)))
}

interface Run {
  batches: Batch[]
  failure: unknown
}

/** How a run is made: 200 people a page, unless said otherwise. */
interface RunOptions extends Partial<Omit<PeopleSeams, "client" | "clock">> {
  /** Ends the run after this many batches, as a process that dies there does. */
  stop?: number
  signal?: AbortSignal
}

/** One run of the people from `cursor` as the store hands it back, up to the window that ends where the clock stands. */
async function run(platform: TestPlatform, cursor: Cursor | null, options: RunOptions = {}): Promise<Run> {
  const { stop = Infinity, signal = NEVER, ...rest } = options
  const seams = { client: clientOf(platform), clock: platform.clock, ...rest }
  const window = { end: new Date(platform.clock.now()).toISOString() }
  const batches: Batch[] = []
  try {
    for await (const batch of syncPeople(seams, stored(cursor), window, signal)) {
      batches.push(batch)
      if (batches.length === stop) break
    }
    return { batches, failure: undefined }
  } catch (err) {
    return { batches, failure: err }
  }
}

/** The cursor of a run's last batch. */
function lastCursor({ batches }: Run): Cursor {
  const batch = batches.at(-1)
  if (batch === undefined) throw new Error("the run yielded no batch")
  return batch.cursor
}

/** Every event the runs yielded, in their order. */
function eventsOf(...runs: Run[]): SourceEvent[] {
  return runs.flatMap(({ batches }) => batches.flatMap(({ events }) => events))
}

/** The cursor of the people once a read of everyone planned at `readAt` has ended. */
function readAt(at: string): { v: number; caughtUp: boolean; readAt: string; read: null } {
  return { v: 1, caughtUp: true, readAt: at, read: null }
}

describe("the people of a Slack workspace", () => {
  test("reads everyone a page at a time as a backfill, a page a batch, and ends the read in its last page's batch", async () => {
    const platform = platformOn([get(FIRST_PAGE, page([MAYA_MEMBER, JONAS_MEMBER], AFTER_JONAS)), get(SECOND_PAGE, page([THEO_MEMBER]))])

    const read = await run(platform, null, { pageSize: 2 })

    expect(read.failure).toBeUndefined()
    expect(askedOf(platform)).toEqual([FIRST_PAGE, SECOND_PAGE])
    expect(read.batches).toStrictEqual([
      {
        events: [personOf(MAYA_MEMBER, "backfill"), personOf(JONAS_MEMBER, "backfill")],
        // One request went: the read owes it 3,000 ms.
        cursor: { v: 1, caughtUp: false, readAt: null, read: { plannedAt: END, next: AFTER_JONAS, paceUntil: "2024-12-06T12:00:03.000Z" } },
        failures: []
      },
      { events: [personOf(THEO_MEMBER, "backfill")], cursor: readAt(END), failures: [] }
    ])

    // A run from the first batch's cursor asks for the second page alone, and ends where the read that went through ended.
    const again = platformOn([get(SECOND_PAGE, page([THEO_MEMBER]))])
    const resumed = await run(again, read.batches[0]?.cursor ?? null, { pageSize: 2 })

    expect(askedOf(again)).toEqual([SECOND_PAGE])
    expect(resumed.batches).toStrictEqual(read.batches.slice(1))
  })

  test("goes on past a page of nobody that gives a cursor, and ends the read at one whose cursor is empty, null or left out", async () => {
    // Slack's guide to paging: "An empty, null, or non-existent next_cursor in the response indicates no further results."
    for (const end of [{ response_metadata: { next_cursor: "" } }, { response_metadata: { next_cursor: null } }, {}]) {
      const platform = platformOn([
        get(FIRST_PAGE, page([], AFTER_JONAS)),
        get(SECOND_PAGE, json({ ok: true, members: [THEO_MEMBER], cache_ts: 1733486400, ...end }))
      ])

      const { batches, failure } = await run(platform, null, { pageSize: 2 })

      expect(failure).toBeUndefined()
      expect(askedOf(platform)).toEqual([FIRST_PAGE, SECOND_PAGE])
      expect(batches.map(({ events, cursor }) => ({ events, cursor }))).toStrictEqual([
        {
          events: [],
          cursor: {
            v: 1,
            caughtUp: false,
            readAt: null,
            read: { plannedAt: END, next: AFTER_JONAS, paceUntil: "2024-12-06T12:00:03.000Z" }
          }
        },
        { events: [personOf(THEO_MEMBER, "backfill")], cursor: readAt(END) }
      ])
    }
  })

  test("reads everyone again 86,400,000 ms after the last read was planned, as a poll, and nothing 86,399,999 ms after", async () => {
    const platform = platformOn([get("users.list?limit=200", page([MAYA_MEMBER]))])
    const lastRead = readAt("2024-12-05T12:00:00.001Z")

    const early = await run(platform, lastRead)

    expect(early).toStrictEqual({ batches: [], failure: undefined })
    expect(askedOf(platform)).toEqual([])

    platform.clock.advance(1)
    const due = await run(platform, lastRead)

    expect(askedOf(platform)).toEqual(["users.list?limit=200"])
    expect(due.batches).toStrictEqual([
      { events: [personOf(MAYA_MEMBER, "poll")], cursor: readAt("2024-12-06T12:00:00.001Z"), failures: [] }
    ])
  })

  test("leaves a member updated after 5,000 ms before the read was planned to the next read, in a page a later run reads too", async () => {
    const maya = { ...MAYA_MEMBER, updated: TOP_SECOND }
    const jonas = { ...JONAS_MEMBER, updated: TOP_SECOND + 1 }
    // Updated after the read's own second, and before the second 5,000 ms before the window's end of a run a minute on.
    const theo = { ...THEO_MEMBER, updated: TOP_SECOND + 25 }
    // A member Slack gives no time for counts as updated at nought.
    const timeless = { ...SLACKBOT_MEMBER, updated: undefined }
    const pages = (): RecordedExchange[] => [get(FIRST_PAGE, page([maya, jonas], AFTER_JONAS)), get(SECOND_PAGE, page([theo, timeless]))]

    // The pages twice: once for the read at END, and once for the next read of everyone.
    const whole = platformOn([...pages(), ...pages()])
    const through = await run(whole, null, { pageSize: 2 })
    const cutShort = platformOn(pages())
    const cut = await run(cutShort, null, { pageSize: 2, stop: 1 })
    cutShort.clock.advance(60_000)
    const after = await run(cutShort, lastCursor(cut), { pageSize: 2 })

    expect(eventsOf(through)).toStrictEqual([personOf(maya, "backfill"), personOf(timeless, "backfill")])
    expect(askedOf(cutShort)).toEqual([FIRST_PAGE, SECOND_PAGE])
    expect(eventsOf(cut, after)).toStrictEqual(eventsOf(through))
    expect(JSON.stringify(lastCursor(after))).toBe(JSON.stringify(lastCursor(through)))
    expect(lastCursor(through)).toStrictEqual(readAt(END))

    // The next read of everyone, a day after the first was planned, takes in the two it left.
    whole.clock.advance(86_400_000)
    const next = await run(whole, lastCursor(through), { pageSize: 2 })

    whole.http.assertAllUsed()
    expect(eventsOf(next)).toStrictEqual([maya, jonas, theo, timeless].map((member) => personOf(member, "poll")))
    expect(lastCursor(next)).toStrictEqual(readAt(A_DAY_ON))
  })

  test("yields a bot, Slackbot and a deleted member as any other person, and marks the bot and Slackbot as bots", async () => {
    const platform = platformOn([get("users.list?limit=200", page([MAYA_MEMBER, TALLYBOT_MEMBER, SLACKBOT_MEMBER, THEO_MEMBER]))])

    const read = await run(platform, null)

    expect(read.failure).toBeUndefined()
    expect(eventsOf(read)).toStrictEqual(
      [MAYA_MEMBER, TALLYBOT_MEMBER, SLACKBOT_MEMBER, THEO_MEMBER].map((member) => personOf(member, "backfill"))
    )
    expect(eventsOf(read)).toMatchObject([
      { objectId: `slack:user:${MAYA}`, payload: { displayName: "Maya Okafor", bot: false } },
      { objectId: `slack:user:${TALLYBOT}`, payload: { displayName: "Tallybot", bot: true } },
      { objectId: "slack:user:USLACKBOT", payload: { displayName: "slackbot", bot: true } },
      { objectId: "slack:user:W0456EFGH", payload: { displayName: "Theo Brandt", bot: false } }
    ])
  })

  test("on a clock that stands, sends ten requests and ends the tenth page's batch with the time 1,500 ms on, and goes on no sooner", async () => {
    // Twelve pages of one person each, each but the last with the cursor of the next.
    const cursors = Array.from({ length: 11 }, (_, index) => `next-${index + 2}`)
    const exchanges = [undefined, ...cursors].map((cursor, index) =>
      get(`users.list?limit=1${cursor === undefined ? "" : `&cursor=${cursor}`}`, page([MAYA_MEMBER], cursors[index]))
    )
    const platform = platformOn(exchanges)

    const first = await run(platform, null, { pageSize: 1 })

    expect(first.failure).toBeUndefined()
    expect(askedOf(platform)).toHaveLength(10)
    expect(first.batches.map(({ resumeAt }) => resumeAt)).toEqual([...Array<undefined>(9).fill(undefined), "2024-12-06T12:00:01.500Z"])
    // Before the tenth request 27,000 ms was owed, within the 28,500 allowed; after it, 30,000.
    expect(first.batches.map(({ cursor }) => cursor).slice(8)).toMatchObject([
      { read: { plannedAt: END, next: "next-10", paceUntil: "2024-12-06T12:00:27.000Z" } },
      { read: { plannedAt: END, next: "next-11", paceUntil: "2024-12-06T12:00:30.000Z" } }
    ])

    platform.clock.advance(1_499)
    const early = await run(platform, lastCursor(first), { pageSize: 1 })
    platform.clock.advance(1)
    const due = await run(platform, lastCursor(first), { pageSize: 1 })

    expect(early.batches).toStrictEqual([{ events: [], cursor: lastCursor(first), failures: [], resumeAt: "2024-12-06T12:00:01.500Z" }])
    expect(askedOf(platform)).toEqual(exchanges.slice(0, 11).map(({ request }) => request.url.slice(`${API}/`.length)))
    // At 1,500 ms the eleventh goes, and the twelfth waits a step of 3,000 ms.
    expect(due.batches.map(({ resumeAt }) => resumeAt)).toEqual(["2024-12-06T12:00:04.500Z"])

    platform.clock.advance(3_000)
    const last = await run(platform, lastCursor(due), { pageSize: 1 })

    platform.http.assertAllUsed()
    expect(last.batches).toStrictEqual([{ events: [personOf(MAYA_MEMBER, "backfill")], cursor: readAt(END), failures: [] }])
  })

  test("rejects as cursor_expired where Slack no longer takes the cursor of a later page, the page before it passed on", async () => {
    const platform = platformOn([
      get(FIRST_PAGE, page([MAYA_MEMBER, JONAS_MEMBER], AFTER_JONAS)),
      get(SECOND_PAGE, json({ ok: false, error: "invalid_cursor" }))
    ])

    const { batches, failure } = await run(platform, null, { pageSize: 2 })

    expect(wordOf(failure)).toBe("cursor_expired")
    expect(askedOf(platform)).toEqual([FIRST_PAGE, SECOND_PAGE])
    expect(batches.map(({ events }) => events)).toStrictEqual([[personOf(MAYA_MEMBER, "backfill"), personOf(JONAS_MEMBER, "backfill")]])
  })

  test("passes on a member that does not fit as the failure of the person its id names, in its page's batch and no other", async () => {
    const unfit = { ...JONAS_MEMBER, updated: "1733200000" }
    const platform = platformOn([get(FIRST_PAGE, page([unfit, MAYA_MEMBER], AFTER_JONAS)), get(SECOND_PAGE, page([THEO_MEMBER]))])

    const { batches, failure } = await run(platform, null, { pageSize: 2 })

    expect(failure).toBeUndefined()
    // The rest of its page is read.
    expect(batches.map(({ events, failures }) => ({ events, failures }))).toStrictEqual([
      {
        events: [personOf(MAYA_MEMBER, "backfill")],
        failures: [{ source: "slack", kind: "person", objectId: `slack:user:${JONAS}`, reason: "schema" }]
      },
      { events: [personOf(THEO_MEMBER, "backfill")], failures: [] }
    ])
  })

  test("takes a member whose id does not read for schema_drift at its place, and passes on nothing of its page", async () => {
    const platform = platformOn([
      get(FIRST_PAGE, page([MAYA_MEMBER, JONAS_MEMBER], AFTER_JONAS)),
      get(SECOND_PAGE, page([THEO_MEMBER, { ...JONAS_MEMBER, id: "jlinde" }]))
    ])

    const { batches, failure } = await run(platform, null, { pageSize: 2 })

    expect(wordOf(failure)).toBe("schema_drift at members.1.id")
    expect(batches.map(({ events }) => events)).toStrictEqual([[personOf(MAYA_MEMBER, "backfill"), personOf(JONAS_MEMBER, "backfill")]])
  })

  test("asks nothing and yields no batch where the read under way, or the last that ended, was planned after its window's end", async () => {
    const platform = platformOn([get(SECOND_PAGE, page([THEO_MEMBER]))])
    const underWay = (plannedAt: string): Cursor => ({
      v: 1,
      caughtUp: false,
      readAt: null,
      read: { plannedAt, next: AFTER_JONAS, paceUntil: null }
    })

    const runs = [await run(platform, underWay(A_MINUTE_ON), { pageSize: 2 }), await run(platform, readAt(A_MINUTE_ON), { pageSize: 2 })]

    expect(runs).toStrictEqual([
      { batches: [], failure: undefined },
      { batches: [], failure: undefined }
    ])
    expect(askedOf(platform)).toEqual([])

    // One planned at the window's end goes on.
    const atTheEnd = await run(platform, underWay(END), { pageSize: 2 })

    expect(askedOf(platform)).toEqual([SECOND_PAGE])
    expect(atTheEnd.batches).toStrictEqual([{ events: [personOf(THEO_MEMBER, "backfill")], cursor: readAt(END), failures: [] }])
  })

  test("reads a cursor it did not write as none: everyone, as a backfill", async () => {
    for (const cursor of ["people", { ...readAt(END), v: 2 }, { ...readAt(END), readAt: "2024-12-06" }, { v: 1, caughtUp: true }]) {
      const platform = platformOn([get("users.list?limit=200", page([MAYA_MEMBER]))])

      const { batches } = await run(platform, cursor)

      expect(batches).toStrictEqual([{ events: [personOf(MAYA_MEMBER, "backfill")], cursor: readAt(END), failures: [] }])
    }
  })

  test("asks nothing more once its signal is aborted, and rejects with the reason", async () => {
    const platform = platformOn([get(FIRST_PAGE, page([MAYA_MEMBER, JONAS_MEMBER], AFTER_JONAS)), get(SECOND_PAGE, page([THEO_MEMBER]))])
    const stop = new AbortController()
    const reason = new Error("the account was paused")
    const batches: Batch[] = []

    const failure = await failureOf(
      (async () => {
        const seams = { client: clientOf(platform), clock: platform.clock, pageSize: 2 }
        for await (const batch of syncPeople(seams, null, { end: END }, stop.signal)) {
          batches.push(batch)
          stop.abort(reason)
        }
      })()
    )

    expect(failure).toBe(reason)
    expect(batches).toHaveLength(1)
    expect(askedOf(platform)).toEqual([FIRST_PAGE])
  })
})
