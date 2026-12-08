import { describe, expect, test } from "vitest"
import { sourceEventSchema, type SourceEvent } from "../../../src/connectors/contract"
import {
  baseVersion,
  contentHash,
  DELETED,
  LEFT,
  messageEvent,
  messageId,
  nextVersion,
  personEvent,
  personName,
  SOURCE,
  timeTs,
  tombstoneEvent,
  tsTime,
  type Place
} from "../../../src/connectors/slack/mapping"
import { messageSchema, userSchema, type SlackMessage, type SlackUser } from "../../../src/connectors/slack/schemas"
import type { Names } from "../../../src/connectors/slack/text"
import { readHead, sortsAfter } from "../../../src/store/events"
import { ACCOUNT, append, openBench } from "../../ingest/support"

// Made up: Maya and Theo of the workspace at tallybrook.slack.com, and its private channel `ledger`, where the messages are read.
const MAYA = "U0123ABCD"
const THEO = "W0456EFGH"
const LEDGER: Place = { id: "C0123ABCD", name: "ledger", visibility: "private", workspaceUrl: "https://tallybrook.slack.com/" }
const POSTED = "1733400000.123456"
const POSTED_AT = "2024-12-05T12:00:00.123Z"
// A reply in the thread of the message posted at POSTED.
const REPLIED = "1733400100.000200"
// Slack writes an edit's time as a whole second: one made in the second of the post lies before the post's ts.
const SAME_SECOND = { user: MAYA, ts: "1733400000.000000" }
const FILE = { id: "F0123ABCD", name: "ledger-write.pdf", title: "Ledger write plan" }
// When the reply that showed a message gone was sent, by Slack's clock.
const GONE_AT = "2024-12-06T09:00:00.000Z"

const PEOPLE = new Map([
  [MAYA, "Maya Okafor"],
  [THEO, "Theo Brandt"]
])
/** The names a read of the ledger channel found: Maya's, Theo's, and the channel's own. */
const NAMES: Names = { user: (id) => PEOPLE.get(id) ?? null, conversation: (id) => (id === LEDGER.id ? "ledger" : null) }
/** A read that found no name at all. */
const NO_NAMES: Names = { user: () => null, conversation: () => null }

/** A message of Maya's, with the members given. */
function message(members: Partial<SlackMessage> = {}): SlackMessage {
  return { ts: POSTED, user: MAYA, text: "The ledger write moves to Monday.", ...members }
}

/** The event of a message's version as a poll yields it, by default under its base name, with the names of the ledger channel's read. */
function eventOf(sent: SlackMessage, version = baseVersion(sent), names = NAMES, place = LEDGER): SourceEvent {
  return messageEvent(place, sent, { version, names, via: "poll" })
}

/** Maya as `users.list` shows her, with the members given. */
function person(members: Partial<SlackUser> = {}): SlackUser {
  return {
    id: MAYA,
    name: "mokafor",
    deleted: false,
    is_bot: false,
    updated: 1_733_400_000,
    profile: { display_name: "Maya", real_name: "Maya Okafor" },
    ...members
  }
}

/** Orders names as the store does where two versions share a time. */
function byStore(one: string, other: string): number {
  return sortsAfter(one, other) ? 1 : sortsAfter(other, one) ? -1 : 0
}

describe("Slack's times", () => {
  test("read a ts as a time cut to the millisecond, split on its dot", () => {
    expect(tsTime(POSTED)).toBe(POSTED_AT)
    expect(tsTime("1733400000.123999")).toBe(POSTED_AT)
    expect(tsTime("1733400000.000000")).toBe("2024-12-05T12:00:00.000Z")
    // Read as a number, this ts would be rounded into the next second: a float keeps no microseconds of it.
    expect(tsTime("1733400000.999999")).toBe("2024-12-05T12:00:00.999Z")
  })

  test("write a time as a ts whose last three decimals are nought, in ten digits and six, which reads back as that time", () => {
    const times = ["2024-12-05T12:00:00.123Z", "2024-12-05T12:00:00.007Z", "2024-12-05T12:00:00.000Z", "2001-09-09T01:46:39.999Z"]

    expect(times.map(timeTs)).toEqual(["1733400000.123000", "1733400000.007000", "1733400000.000000", "0999999999.999000"])
    expect(times.map((time) => tsTime(timeTs(time)))).toEqual(times)
  })

  test("name a message by its conversation and its ts, which is unique only within the conversation", () => {
    expect(messageId(LEDGER.id, POSTED)).toBe("C0123ABCD:1733400000.123456")
  })
})

describe("the names of a Slack message's versions", () => {
  test("name a message by its ts, and an edited one by the later of its edit's second and its ts, then +edited", () => {
    expect(baseVersion(message())).toBe(POSTED)
    expect(baseVersion(message({ edited: { user: MAYA, ts: "1733400100.000000" } }))).toBe("1733400100.000000+edited")
    expect(baseVersion(message({ edited: SAME_SECOND }))).toBe(`${POSTED}+edited`)
  })

  test("give the base name where memory holds no name of it, and each further content the next counter from #02", () => {
    const edited = `${POSTED}+edited`
    // Memory holds nothing of the message, a version of another base, a first message left out, or its deletion.
    const otherwise = [null, POSTED, `${POSTED}#05`, LEFT, DELETED]

    expect(otherwise.map((remembered) => nextVersion(edited, remembered))).toEqual(Array(5).fill(edited))
    expect(nextVersion(POSTED, null)).toBe(POSTED)
    expect(nextVersion(POSTED, POSTED)).toBe(`${POSTED}#02`)
    expect(nextVersion(POSTED, `${POSTED}#02`)).toBe(`${POSTED}#03`)
    expect(nextVersion(POSTED, `${POSTED}#09`)).toBe(`${POSTED}#10`)
    expect(nextVersion(edited, edited)).toBe(`${edited}#02`)
    expect(nextVersion(edited, `${edited}#07`)).toBe(`${edited}#08`)
  })

  test("give none after #99, so that a hundredth content under one name is no version", () => {
    const names = [POSTED]
    for (let next = nextVersion(POSTED, POSTED); next !== null; next = nextVersion(POSTED, next)) names.push(next)

    expect(names).toHaveLength(99)
    expect(names.slice(-2)).toEqual([`${POSTED}#98`, `${POSTED}#99`])
    expect(names.toSorted(byStore)).toEqual(names)
    expect(nextVersion(POSTED, `${POSTED}#99`)).toBeNull()
  })

  test("sort as the store sorts them: a further content after its name, an edit of the post's second after both, the deletion last", () => {
    const made = [
      baseVersion(message()),
      nextVersion(POSTED, POSTED),
      nextVersion(POSTED, `${POSTED}#98`),
      baseVersion(message({ edited: SAME_SECOND })),
      nextVersion(`${POSTED}+edited`, `${POSTED}+edited`),
      nextVersion(`${POSTED}+edited`, `${POSTED}+edited#02`),
      baseVersion(message({ edited: { user: MAYA, ts: "1733400001.000000" } })),
      DELETED
    ]
    const names = [
      POSTED,
      `${POSTED}#02`,
      `${POSTED}#99`,
      `${POSTED}+edited`,
      `${POSTED}+edited#02`,
      `${POSTED}+edited#03`,
      "1733400001.000000+edited",
      "deleted"
    ]

    expect(made).toEqual(names)
    expect(names.toReversed().toSorted(byStore)).toEqual(names)
  })

  test("time an edit made in the second of its post as the post, and name it after the post and after the post's #02", () => {
    // As a real reply showed them: the edit's whole second, and the ts of the post in that second.
    const post = message({ ts: "1586016596.005200" })
    const edit = message({
      ts: "1586016596.005200",
      text: "The ledger write moves to Tuesday.",
      edited: { user: MAYA, ts: "1586016596.000000" }
    })
    const [posted, again, edited] = [eventOf(post), eventOf(post, "1586016596.005200#02"), eventOf(edit)]

    expect(nextVersion(baseVersion(post), posted.sourceVersion)).toBe(again.sourceVersion)
    expect([posted, again, edited].map(({ occurredAt }) => occurredAt)).toEqual(Array(3).fill("2020-04-04T16:09:56.005Z"))
    expect([sortsAfter(edited.sourceVersion, posted.sourceVersion), sortsAfter(edited.sourceVersion, again.sourceVersion)]).toEqual([
      true,
      true
    ])
  })
})

describe("the hash of what a Slack message says", () => {
  test("changes with each thing a version carries that can change under one name", () => {
    const changed = [
      message({ text: "The ledger write moves to Tuesday." }),
      message({ subtype: "me_message" }),
      message({ user: THEO }),
      message({ thread_ts: "1733399000.000100" }),
      message({ files: [FILE] }),
      message({ files: [{ ...FILE, title: "Ledger write plan, second draft" }] }),
      message({ files: [{ ...FILE, name: "ledger-write-2.pdf" }] }),
      message({ files: [{ ...FILE, id: "F0456EFGH" }] })
    ]
    const hashes = [
      contentHash(message(), "private"),
      ...changed.map((sent) => contentHash(sent, "private")),
      contentHash(message(), "public"),
      contentHash(message(), "dm")
    ]

    expect(new Set(hashes).size).toBe(11)
    expect(hashes.every((hash) => /^[0-9a-f]{16}$/.test(hash))).toBe(true)
  })

  test("stays the same for what a version does not carry, and for a first message's own ts as its thread's", () => {
    const sent = { type: "message", user: MAYA, ts: POSTED, text: "The ledger write moves to Monday." }
    const same = [
      { ...sent, reply_count: 2, latest_reply: REPLIED },
      { ...sent, reactions: [{ name: "white_check_mark", users: [THEO], count: 1 }] },
      // A first message gains its own ts as its thread's with its first reply.
      { ...sent, thread_ts: POSTED, reply_count: 1, latest_reply: REPLIED }
    ]

    expect(same.map((read) => contentHash(messageSchema.parse(read), "private"))).toEqual(
      Array(3).fill(contentHash(messageSchema.parse(sent), "private"))
    )
  })

  // Memory keeps these hashes from one version of the app to the next: a hash made otherwise would yield every message again.
  test("is the first sixteen hex digits of SHA-256 over the JSON of what it covers", () => {
    const files = [
      { id: "F0123ABCD", name: "plan.pdf", title: "Plan" },
      { id: "F0456EFGH", name: "notes.md" }
    ]
    const reply = message({ ts: REPLIED, thread_ts: POSTED, subtype: "file_share", text: "Both.", files })

    // Hashed apart from this code: ["The ledger write moves to Monday.",null,"U0123ABCD",null,[],"private"], and
    // ["Both.","file_share","U0123ABCD","1733400000.123456",[["F0123ABCD","plan.pdf","Plan"],["F0456EFGH","notes.md",null]],"private"].
    expect([contentHash(message(), "private"), contentHash(reply, "private")]).toEqual(["b773c67bcb02d682", "e5ce1bb2213d5717"])
  })
})

describe("a Slack message as an event", () => {
  test("makes of a first message the event the contract takes", () => {
    const sent = message({ text: `<@${THEO}> the ledger write moves to Monday.`, files: [FILE] })

    expect(messageEvent(LEDGER, sent, { version: POSTED, names: NAMES, via: "backfill" })).toStrictEqual({
      source: "slack",
      objectId: "C0123ABCD:1733400000.123456",
      kind: "message",
      op: "upsert",
      sourceVersion: "1733400000.123456",
      via: "backfill",
      occurredAt: "2024-12-05T12:00:00.123Z",
      actorRef: "slack:user:U0123ABCD",
      visibility: "private",
      payload: {
        url: "https://tallybrook.slack.com/archives/C0123ABCD/p1733400000123456",
        createdAt: "2024-12-05T12:00:00.123Z",
        authorName: "Maya Okafor",
        containerId: "C0123ABCD",
        containerName: "ledger",
        parentId: null,
        text: "@Theo Brandt the ledger write moves to Monday.\n[file: Ledger write plan]"
      }
    })
  })

  test("links a reply to its place in its thread, and names the thread's first message as its parent", () => {
    const reply = message({ ts: REPLIED, user: THEO, thread_ts: POSTED })
    const inThread = {
      url: "https://tallybrook.slack.com/archives/C0123ABCD/p1733400100000200?thread_ts=1733400000.123456&cid=C0123ABCD",
      parentId: "C0123ABCD:1733400000.123456"
    }

    expect(eventOf(reply)).toMatchObject({ objectId: "C0123ABCD:1733400100.000200", payload: inThread })
    // A reply also sent to the channel, as history shows it.
    expect(eventOf({ ...reply, subtype: "thread_broadcast" })).toMatchObject({ payload: inThread })
    // A first message carries its own ts as its thread's once it has a reply.
    expect(eventOf(message({ thread_ts: POSTED, reply_count: 1, latest_reply: REPLIED }))).toMatchObject({
      payload: { url: "https://tallybrook.slack.com/archives/C0123ABCD/p1733400000123456", parentId: null }
    })
  })

  test("credits an edit to whoever made it, and one Slack names nobody for to the author", () => {
    const byTheo = message({ edited: { user: THEO, ts: "1733400100.000000" } })
    const byNobody = message({ edited: { ts: "1733400100.000000" } })

    expect([byTheo, byNobody, message()].map((sent) => eventOf(sent).actorRef)).toEqual([
      "slack:user:W0456EFGH",
      "slack:user:U0123ABCD",
      "slack:user:U0123ABCD"
    ])
    expect(eventOf(byTheo).payload).toMatchObject({ authorName: "Maya Okafor" })
  })

  test("times a version by the ts its name begins with, and the message by its post", () => {
    const edited = message({ text: "Tuesday, then.", edited: { user: MAYA, ts: "1733400100.000000" } })
    const read: [SlackMessage, string][] = [
      [message(), POSTED],
      [message({ text: "Monday, then." }), `${POSTED}#02`],
      [edited, "1733400100.000000+edited"],
      [edited, "1733400100.000000+edited#03"],
      // A name memory holds, yielded again from a read that already shows a later edit: the name says which version it is.
      [edited, `${POSTED}#02`]
    ]
    const events = read.map(([sent, version]) => eventOf(sent, version))

    expect(events.map(({ sourceVersion }) => sourceVersion)).toEqual(read.map(([, version]) => version))
    expect(events.map(({ occurredAt }) => occurredAt)).toEqual([
      POSTED_AT,
      POSTED_AT,
      "2024-12-05T12:01:40.000Z",
      "2024-12-05T12:01:40.000Z",
      POSTED_AT
    ])
    expect(events.map(({ payload }) => payload?.createdAt)).toEqual(Array(5).fill(POSTED_AT))
  })

  test("takes the conversation's id, name and visibility, and names no author where the read found no name", () => {
    const places: Place[] = [
      { ...LEDGER, id: "C0456EFGH", name: "design", visibility: "public" },
      { ...LEDGER, id: "D0123ABCD", name: "Theo Brandt", visibility: "dm" },
      { ...LEDGER, id: "G0123ABCD", name: null, visibility: "dm" }
    ]
    const events = places.map((place) => eventOf(message({ text: `<@${THEO}>, Monday.` }), POSTED, NO_NAMES, place))

    expect(events.map(({ objectId, visibility }) => [objectId, visibility])).toEqual([
      ["C0456EFGH:1733400000.123456", "public"],
      ["D0123ABCD:1733400000.123456", "dm"],
      ["G0123ABCD:1733400000.123456", "dm"]
    ])
    expect(events.map(({ payload }) => payload)).toMatchObject([
      { url: "https://tallybrook.slack.com/archives/C0456EFGH/p1733400000123456", containerName: "design", authorName: null },
      { url: "https://tallybrook.slack.com/archives/D0123ABCD/p1733400000123456", containerName: "Theo Brandt", authorName: null },
      { url: "https://tallybrook.slack.com/archives/G0123ABCD/p1733400000123456", containerName: null, authorName: null }
    ])
    expect(events.map(({ payload }) => payload)).toMatchObject(Array(3).fill({ text: "@someone, Monday." }))
  })
})

describe("the deletion of a Slack message", () => {
  test("is a tombstone named deleted, timed by Slack's clock, with no content and no actor", () => {
    // A first walk meets the placeholder of a first message deleted while its replies stay.
    expect(tombstoneEvent(LEDGER, POSTED, { at: GONE_AT, via: "backfill" })).toStrictEqual({
      source: "slack",
      objectId: "C0123ABCD:1733400000.123456",
      kind: "message",
      op: "tombstone",
      sourceVersion: "deleted",
      via: "backfill",
      occurredAt: "2024-12-06T09:00:00.000Z",
      actorRef: null,
      visibility: "private",
      payload: null
    })
  })
})

describe("the versions of a Slack message in the store", () => {
  // Made in this order: the post, another content under its name, an edit in the post's second, another content under that.
  const VERSIONS = [
    eventOf(message()),
    eventOf(message({ text: "The ledger write moves to Monday, at ten." }), `${POSTED}#02`),
    eventOf(message({ text: "Tuesday.", edited: SAME_SECOND })),
    eventOf(message({ text: "Tuesday, at ten.", edited: SAME_SECOND }), `${POSTED}+edited#02`)
  ]

  test.each([
    ["in the order they were made", VERSIONS],
    ["newest first", VERSIONS.toReversed()]
  ])("leave the last one made the newest, and then the deletion, stored %s", (_order, versions) => {
    const bench = openBench()
    const head = () => readHead(bench.db, { accountId: ACCOUNT, source: SOURCE, objectId: messageId(LEDGER.id, POSTED) })
    for (const version of versions) append(bench, [version])
    const newest = head()
    append(bench, [tombstoneEvent(LEDGER, POSTED, { at: GONE_AT, via: "poll" })])

    expect(newest).toMatchObject({ op: "upsert", sourceVersion: `${POSTED}+edited#02`, occurredAt: POSTED_AT })
    expect(head()).toMatchObject({ op: "tombstone", sourceVersion: "deleted", occurredAt: GONE_AT })
  })
})

describe("a Slack person as an event", () => {
  test("makes of a person the event the contract takes, under the id every other event names them by", () => {
    expect(personEvent(person(), "backfill")).toStrictEqual({
      source: "slack",
      objectId: "slack:user:U0123ABCD",
      kind: "person",
      op: "upsert",
      sourceVersion: "1733400000",
      via: "backfill",
      occurredAt: "2024-12-05T12:00:00.000Z",
      actorRef: null,
      visibility: "public",
      payload: { url: null, createdAt: null, displayName: "Maya", handle: "mokafor", email: null, bot: false }
    })
    expect(personEvent(person(), "poll").objectId).toBe(eventOf(message()).actorRef)
  })

  test("names a person by the name they chose, else their full name, else their handle, else their id", () => {
    // Slack's pages on people say that a name not given may be left out, null or empty: each is passed over alike.
    const people: [SlackUser, string][] = [
      [person(), "Maya"],
      [person({ profile: { real_name: "Maya Okafor" } }), "Maya Okafor"],
      [person({ profile: { display_name: null, real_name: "Maya Okafor" } }), "Maya Okafor"],
      [person({ profile: { display_name: "", real_name: "Maya Okafor" } }), "Maya Okafor"],
      [person({ profile: { display_name: "", real_name: "" } }), "mokafor"],
      [person({ profile: {} }), "mokafor"],
      [person({ profile: undefined }), "mokafor"],
      [person({ name: "", profile: { display_name: null, real_name: null } }), MAYA],
      [{ id: MAYA }, MAYA]
    ]

    expect(people.map(([user]) => personEvent(user, "poll").payload)).toMatchObject(people.map(([, displayName]) => ({ displayName })))
    expect(people.map(([user]) => personName(user))).toEqual(people.map(([, name]) => (name === MAYA ? null : name)))
  })

  test("takes Slack's handle where it gives one, and no address", () => {
    expect([person(), person({ name: "" }), { id: MAYA }].map((user) => personEvent(user, "poll").payload)).toMatchObject([
      { handle: "mokafor", email: null },
      { handle: null, email: null },
      { handle: null, email: null }
    ])
  })

  test("marks a bot, and Slackbot, which Slack does not mark", () => {
    // Slackbot as Slack's guide to paging shows it: updated at nought, with no display name, and not a bot by its mark.
    const slackbot = userSchema.parse({
      id: "USLACKBOT",
      name: "slackbot",
      deleted: false,
      is_bot: false,
      updated: 0,
      profile: { real_name: "slackbot" }
    })
    const people = [person(), person({ id: "U0789IJKL", name: "deploybot", is_bot: true }), slackbot]

    expect(people.map((user) => personEvent(user, "poll").payload)).toMatchObject([
      { bot: false },
      { bot: true },
      { bot: true, displayName: "slackbot" }
    ])
  })

  test("names a version by the second Slack last updated the person, in ten digits, so that the names sort as the times do", () => {
    const updated = [0, undefined, 999_999_999, 1_000_000_000, 1_733_400_000]
    const events = updated.map((at) => personEvent(person({ updated: at }), "poll"))

    expect(events.map(({ sourceVersion, occurredAt }) => [sourceVersion, occurredAt])).toEqual([
      ["0000000000", "1970-01-01T00:00:00.000Z"],
      // Slack gives Slackbot a time of nought: a person it gives no time for counts as never updated.
      ["0000000000", "1970-01-01T00:00:00.000Z"],
      ["0999999999", "2001-09-09T01:46:39.000Z"],
      ["1000000000", "2001-09-09T01:46:40.000Z"],
      ["1733400000", "2024-12-05T12:00:00.000Z"]
    ])
    expect(
      events
        .map(({ sourceVersion }) => sourceVersion)
        .toReversed()
        .toSorted(byStore)
    ).toEqual(events.map(({ sourceVersion }) => sourceVersion))
  })
})

describe("what the Slack mapping writes", () => {
  // Each kind at its fullest and at its barest.
  test("is only events the event schema takes", () => {
    const events = [
      eventOf(message({ text: `<@${THEO}> in <#${LEDGER.id}>: <https://tracker.tallybrook.test/LED-42|LED-42>`, files: [FILE] })),
      eventOf(message({ ts: REPLIED, thread_ts: POSTED, subtype: "thread_broadcast" })),
      eventOf(message({ text: "", edited: { ts: "1733400100.000000" } }), "1733400100.000000+edited#99"),
      eventOf(message(), POSTED, NO_NAMES, { ...LEDGER, id: "G0123ABCD", name: null, visibility: "dm" }),
      tombstoneEvent(LEDGER, POSTED, { at: GONE_AT, via: "backfill" }),
      personEvent(person(), "backfill"),
      personEvent({ id: "USLACKBOT", updated: 0 }, "poll"),
      personEvent({ id: MAYA, name: "", profile: { display_name: "", real_name: null } }, "poll")
    ]

    expect(events.map((event) => sourceEventSchema.parse(event))).toStrictEqual(events)
  })
})
