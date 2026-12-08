import { describe, expect, test } from "vitest"
import { z } from "zod"
import { PAYLOAD_SCHEMAS, type SourceEvent } from "../../../src/connectors/contract"
import { allowSource, CONNECTORS } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import {
  answerSlack,
  createTestPlatform,
  FakeClock,
  loadRecordedSource,
  SLACK_WORKSPACE,
  type RecordedExchange,
  type RecordedResponse,
  type TestPlatform
} from "../../../src/testing/index"
import { API, askedOf, NEVER, subjectOn } from "./scripted"

// The shared suite compares the names of versions and never a payload, and the connector's other tests run on replies written
// one by one. This one holds what the connector makes of the file the suite runs on, and that the file is the workspace's.

/** Slack's replies as they are written from its reference: the file the shared suite runs on. */
const WRITTEN = loadRecordedSource("slack", "written")
const AT = "2026-10-10T10:00:00.000Z"
const DURING = "2026-10-09T09:00:00.000Z"
// The made-up texts the file plants: in the workspace, in the page that does not fit, and in what Slack says as it refuses.
const IN_WORKSPACE = "cinder-wharf"
const IN_MISFITS = "gannet-moraine"
const IN_REFUSALS = "bramble-osprey"
const READ = "C0123ABCD"
const MAYA_REF = "slack:user:U0123ABCD"
const JONAS_REF = "slack:user:U0789IJKL"
const THEO_REF = "slack:user:W0456EFGH"
/** Where Slack links a message of the read channel: the workspace's own address, which only a browser opens. */
const ARCHIVE = `https://tallybrook.slack.com/archives/${READ}`
/** What a first read at AT asks for a page of the read channel's history with: from 90 days before AT to the message `latest`. */
const PAGE_AFTER = (latest: string): string =>
  `conversations.history?channel=${READ}&limit=2&oldest=1783850400.000000&latest=${latest}&inclusive=false`
/** What a first read at AT asks for a thread of the read channel with: every reply up to 5 seconds before AT. */
const THREAD = (parent: string): string =>
  `conversations.replies?channel=${READ}&ts=${parent}&limit=2&latest=1791626395.000000&inclusive=true`

// What a reply that refuses says, besides its error: Slack's messages, which a careless client would repeat.
const REFUSAL_SCHEMA = z.object({ ok: z.literal(false), error: z.string(), response_metadata: z.object({ messages: z.array(z.string()) }) })
const PAGE_SCHEMA = z.object({ messages: z.array(z.record(z.string(), z.unknown())) })
const PEOPLE_SCHEMA = z.object({ members: z.array(z.object({ profile: z.object({ display_name: z.string() }) })) })
const CHANNEL_SCHEMA = z.object({ channel: z.object({ name: z.string() }) })
const FILES_SCHEMA = z.object({ files: z.array(z.object({ title: z.string() })).optional(), text: z.string().optional() })

/** The message Maya opened the thread of the floor plan with: the planted word first, and Theo named by his id. */
const FLOOR_PLAN: SourceEvent = {
  source: "slack",
  objectId: `${READ}:1791191550.481207`,
  kind: "message",
  op: "upsert",
  sourceVersion: "1791191550.481207",
  via: "backfill",
  occurredAt: "2026-10-05T09:12:30.481Z",
  actorRef: MAYA_REF,
  visibility: "private",
  payload: {
    url: `${ARCHIVE}/p1791191550481207`,
    createdAt: "2026-10-05T09:12:30.481Z",
    authorName: "Maya",
    containerId: READ,
    containerName: "cinder-wharf",
    parentId: null,
    text: "cinder-wharf wants the floor plan by Friday. @Theo Brandt, can you take it?"
  }
}

/** Theo's reply, edited inside the second he posted it in: a link with its label, and the edit named after the post's own ts. */
const LINKED_REPLY: SourceEvent = {
  source: "slack",
  objectId: `${READ}:1791192011.104882`,
  kind: "message",
  op: "upsert",
  sourceVersion: "1791192011.104882+edited",
  via: "backfill",
  occurredAt: "2026-10-05T09:20:11.104Z",
  actorRef: THEO_REF,
  visibility: "private",
  payload: {
    url: `${ARCHIVE}/p1791192011104882?thread_ts=1791191550.481207&cid=${READ}`,
    createdAt: "2026-10-05T09:20:11.104Z",
    authorName: "Theo Brandt",
    containerId: READ,
    containerName: "cinder-wharf",
    parentId: `${READ}:1791191550.481207`,
    text: "On it, the draft is plan 7 (https://drive.tallybrook.test/plan-7)."
  }
}

/** Jonas sharing the second draft: the planted word in the middle of his text, and a line for the file by its title. */
const FILE_SHARE: SourceEvent = {
  source: "slack",
  objectId: `${READ}:1791295431.672310`,
  kind: "message",
  op: "upsert",
  sourceVersion: "1791295431.672310",
  via: "backfill",
  occurredAt: "2026-10-06T14:03:51.672Z",
  actorRef: JONAS_REF,
  visibility: "private",
  payload: {
    url: `${ARCHIVE}/p1791295431672310`,
    createdAt: "2026-10-06T14:03:51.672Z",
    authorName: "Jonas at cinder-wharf",
    containerId: READ,
    containerName: "cinder-wharf",
    parentId: null,
    text: "The second draft for cinder-wharf, with the stairs moved.\n[file: Floor plan for cinder-wharf, second draft]"
  }
}

/** Maya's message edited ten minutes on to name a channel: the version is the edit's second, the event's time with it. */
const EDITED_TO_NAME_A_CHANNEL: SourceEvent = {
  source: "slack",
  objectId: `${READ}:1791479144.310000`,
  kind: "message",
  op: "upsert",
  sourceVersion: "1791479702.000000+edited",
  via: "backfill",
  occurredAt: "2026-10-08T17:15:02.000Z",
  actorRef: MAYA_REF,
  visibility: "private",
  payload: {
    url: `${ARCHIVE}/p1791479144310000`,
    createdAt: "2026-10-08T17:05:44.310Z",
    authorName: "Maya",
    containerId: READ,
    containerName: "cinder-wharf",
    parentId: null,
    text: "The review is on Thursday at 11, in #general."
  }
}

/** The message Theo deleted while Maya's reply to it lives on: Slack shows its placeholder, timed by the page's own date. */
const DELETION: SourceEvent = {
  source: "slack",
  objectId: `${READ}:1791373202.008411`,
  kind: "message",
  op: "tombstone",
  sourceVersion: "deleted",
  via: "backfill",
  occurredAt: AT,
  actorRef: null,
  visibility: "private",
  payload: null
}

/** A person as the list of people shows them: who is in a workspace is shown to everyone in it. */
function person(id: string, updated: string, displayName: string, handle: string, bot = false): SourceEvent {
  return {
    source: "slack",
    objectId: `slack:user:${id}`,
    kind: "person",
    op: "upsert",
    sourceVersion: String(Date.parse(updated) / 1_000),
    via: "backfill",
    occurredAt: updated,
    actorRef: null,
    visibility: "public",
    payload: { url: null, createdAt: null, displayName, handle, email: null, bot }
  }
}

interface WholeRead {
  /** Every event of every batch, stream by stream in the order the connector names its streams. */
  events: SourceEvent[]
  platform: TestPlatform
}

/** One read of each stream of the file from no cursor, at its own moment, by the connector the registry builds from it. */
async function readWhole(): Promise<WholeRead> {
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.slack, undefined)
  const platform = createTestPlatform({ clock: new FakeClock(Date.parse(AT)), allowList, recordings: WRITTEN.exchanges })
  const connector = subjectOn(WRITTEN).build(platform)
  const events: SourceEvent[] = []
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, null, { end: AT }, NEVER)) events.push(...batch.events)
  }
  return { events, platform }
}

/** The events a read yielded for one object. */
function eventsOf(events: readonly SourceEvent[], objectId: string): SourceEvent[] {
  return events.filter((event) => event.objectId === objectId)
}

/** What a message's event says. */
function textOf({ payload }: SourceEvent): string {
  return PAYLOAD_SCHEMAS.message.parse(payload).text
}

/** The one exchange a staged section of the file holds. */
function onlyOf(staged: { exchanges?: RecordedExchange[] } | undefined): RecordedExchange {
  const [exchange, ...more] = staged?.exchanges ?? []
  if (exchange === undefined || more.length > 0) throw new Error("a staged section of the file holds no exchange, or more than one")
  return exchange
}

/** A reply's body as JSON. */
function bodyOf({ response }: RecordedExchange): unknown {
  return JSON.parse(response.body ?? "")
}

/** What the made-up workspace answers a request at a moment, which has to be one the stand-in answers. */
function answeredAt({ request }: RecordedExchange, moment: string): RecordedResponse {
  const reply = answerSlack(request, SLACK_WORKSPACE, Date.parse(moment))
  if (reply === undefined) throw new Error(`the stand-in answers no ${request.method} ${new URL(request.url).pathname} of that form`)
  return reply
}

describe("the replies written for the Slack connector, and what it makes of them", () => {
  test("is what the made-up workspace answers each request at the moment its reply's date names, one of the suite's four", () => {
    const answered = [...(WRITTEN.exchanges ?? []), ...(WRITTEN.credential?.exchanges ?? [])]
    const moments = answered.map(({ response }) => new Date(response.headers?.date ?? "").toISOString())

    expect(answered.length).toBeGreaterThan(0)
    for (const [index, exchange] of answered.entries()) expect(exchange.response).toEqual(answeredAt(exchange, moments[index] ?? ""))
    // The moment inside the recording, the file's own, and one and two minutes after it: the suite reads at each.
    expect([...new Set(moments)].sort()).toEqual([DURING, AT, "2026-10-10T10:01:00.000Z", "2026-10-10T10:02:00.000Z"])
  })

  test("refuses a token, and tells of one without groups:read, as auth.test does, beside what the workspace answers", () => {
    const refused = onlyOf(WRITTEN.refused)
    const underPermitted = onlyOf(WRITTEN.underPermitted)
    const granted = answeredAt(underPermitted, AT)
    const scopes = SLACK_WORKSPACE.scopes.filter((scope) => scope !== "groups:read")

    for (const { request } of [refused, underPermitted]) expect(request).toEqual({ method: "POST", url: `${API}/auth.test` })
    expect(REFUSAL_SCHEMA.parse(bodyOf(refused)).error).toBe("invalid_auth")
    expect(underPermitted.response).toEqual({ ...granted, headers: { ...granted.headers, "x-oauth-scopes": scopes.join(",") } })
    expect(WRITTEN.underPermitted?.missing).toEqual(["groups:read"])
  })

  test("limits the second page of a first read with Slack's 429 and a wait in seconds, and so does the file of the time", () => {
    const limited = onlyOf(WRITTEN.rateLimited)

    expect(limited.request.url).toBe(`${API}/${PAGE_AFTER("1791479144.310000")}`)
    expect([limited.response.status, limited.response.headers?.["retry-after"]]).toEqual([429, "30"])
    expect(REFUSAL_SCHEMA.parse(bodyOf(limited)).error).toBe("ratelimited")
    // Thirty seconds after the moment the limit met the read at, which is the file's own.
    expect(WRITTEN.rateLimited?.retryAt).toBe("2026-10-10T10:00:30.000Z")
  })

  test("breaks one message of the third page and the whole second page, and leaves the rest as the workspace answers it", () => {
    const item = onlyOf(WRITTEN.wrongItem)
    const page = onlyOf(WRITTEN.wrongPage)
    const asItIs = answeredAt(item, AT)
    const messages = PAGE_SCHEMA.parse(JSON.parse(asItIs.body ?? "")).messages

    expect(item.request.url).toBe(`${API}/${PAGE_AFTER("1791373202.008411")}`)
    expect([item.response.status, item.response.headers]).toEqual([asItIs.status, asItIs.headers])
    // The message that shares the floor plan, with a number where its text belongs.
    expect(bodyOf(item)).toEqual({
      ...z.record(z.string(), z.unknown()).parse(JSON.parse(asItIs.body ?? "")),
      messages: messages.map((shown) => (shown.ts === "1791295431.672310" ? { ...shown, text: 14 } : shown))
    })
    expect(WRITTEN.wrongItem?.failures).toEqual([{ source: "slack", kind: "message", objectId: `${READ}:1791295431.672310` }])
    // The second page as a proxy in the way would answer it: no JSON at all.
    expect(page.request.url).toBe(`${API}/${PAGE_AFTER("1791479144.310000")}`)
    expect(page.response.headers?.["content-type"]).toBe("text/html; charset=utf-8")
    expect(() => JSON.parse(page.response.body ?? "")).toThrow(SyntaxError)
  })

  test("maps a person's message, an edited reply with a link, a shared file and an edit that names a channel to whole events", async () => {
    const { events } = await readWhole()

    // A person named in a text is written by the name Slack shows them by; Theo chose none, so his full name stands.
    expect(eventsOf(events, FLOOR_PLAN.objectId)).toStrictEqual([FLOOR_PLAN])
    expect(eventsOf(events, LINKED_REPLY.objectId)).toStrictEqual([LINKED_REPLY])
    expect(eventsOf(events, FILE_SHARE.objectId)).toStrictEqual([FILE_SHARE])
    expect(eventsOf(events, EDITED_TO_NAME_A_CHANNEL.objectId)).toStrictEqual([EDITED_TO_NAME_A_CHANNEL])
    // Slack's word for everyone who is there, and every message of the private channel is marked private.
    expect(eventsOf(events, `${READ}:1791622053.091552`).map(textOf)).toEqual(["@here the call with the client moved to 15:00."])
    expect([...new Set(events.filter(({ kind }) => kind === "message").map(({ visibility }) => visibility))]).toEqual(["private"])
  })

  test("deletes the message Slack shows as a placeholder, keeps the reply that lives on, and reads a person's reply to a bot", async () => {
    const { events } = await readWhole()

    expect(eventsOf(events, DELETION.objectId)).toStrictEqual([DELETION])
    expect(eventsOf(events, `${READ}:1791373339.551000`).map((event) => [event.actorRef, textOf(event)])).toEqual([
      [MAYA_REF, "Thursday works."]
    ])
    // The bot's post is left out, and Jonas's reply to it is read with its thread.
    expect(eventsOf(events, `${READ}:1791477000.120000`)).toEqual([])
    expect(eventsOf(events, `${READ}:1791477667.903114`).map(({ actorRef }) => actorRef)).toEqual([JONAS_REF])
  })

  test("yields the workspace's people by the names Slack shows them by, its bot marked", async () => {
    const { events } = await readWhole()

    expect(events.filter(({ kind }) => kind === "person")).toStrictEqual([
      person("U0123ABCD", "2026-09-15T08:00:00.000Z", "Maya", "mokafor"),
      person("U0789IJKL", "2026-10-09T18:00:00.000Z", "Jonas at cinder-wharf", "jlinde"),
      person("W0456EFGH", "2026-09-15T08:05:00.000Z", "Theo Brandt", "tbrandt"),
      person("U0246MNOP", "2026-09-15T08:10:00.000Z", "Tallybot", "tallybot", true)
    ])
  })

  test("yields what the file says it holds in 15 requests, each page of history with both its bounds", async () => {
    const { events, platform } = await readWhole()

    const named = events.map(({ source, objectId, sourceVersion }) => `${source} ${objectId} ${sourceVersion}`)

    expect(named).toHaveLength(WRITTEN.holds.length)
    expect(new Set(named)).toEqual(
      new Set(WRITTEN.holds.map(({ source, objectId, sourceVersion }) => `${source} ${objectId} ${sourceVersion}`))
    )
    // The people, then each page of the channel newest first, and after it the threads it made due.
    expect(events.filter(({ kind }) => kind === "message").map(({ objectId, sourceVersion }) => [objectId, sourceVersion])).toEqual([
      [`${READ}:1791622053.091552`, "1791622053.091552"],
      [`${READ}:1791479144.310000`, "1791479702.000000+edited"],
      [`${READ}:1791559330.703114`, "1791559330.703114"],
      [`${READ}:1791373202.008411`, "deleted"],
      [`${READ}:1791477667.903114`, "1791477667.903114"],
      [`${READ}:1791373339.551000`, "1791373339.551000"],
      [`${READ}:1791295431.672310`, "1791295431.672310"],
      [`${READ}:1791191550.481207`, "1791191550.481207"],
      [`${READ}:1791192011.104882`, "1791192011.104882+edited"],
      [`${READ}:1791536398.000000`, "1791536398.000000"]
    ])
    // Who the token is and the channel looked up first, then each page with its threads, and each person's name once.
    expect(askedOf(platform)).toEqual([
      "users.list?limit=2",
      "users.list?limit=2&cursor=dXNlcjpXMDQ1NkVGR0g%3D",
      "auth.test",
      `conversations.info?channel=${READ}`,
      PAGE_AFTER("1791626395.000000"),
      "users.info?user=U0789IJKL",
      "users.info?user=U0123ABCD",
      THREAD("1791479144.310000"),
      "users.info?user=W0456EFGH",
      PAGE_AFTER("1791479144.310000"),
      THREAD("1791477000.120000"),
      THREAD("1791373202.008411"),
      PAGE_AFTER("1791373202.008411"),
      THREAD("1791191550.481207"),
      `${THREAD("1791191550.481207")}&cursor=bmV4dF90czoxNzkxNTM2Mzk4MDAwMDAw`
    ])
  })

  test("writes one log record for the walk it ended, with counts and nothing of what the file holds", async () => {
    const { platform } = await readWhole()

    expect(platform.logger.records.filter(({ level }) => level !== "debug")).toStrictEqual([
      {
        level: "info",
        scope: "slack",
        event: "walk_ended",
        fields: { kind: "backfill", pages: 3, threads: 4, upserts: 9, skipped: 1, deletions: 0, held: 0, whole: true }
      }
    ])
    platform.logger.assertNoContent(WRITTEN.planted ?? [])
  })

  test("plants a text in a person's name, the channel's, a file's title, a text's start and middle, and what Slack says as it refuses", () => {
    const bodies = (path: string): unknown[] =>
      (WRITTEN.exchanges ?? []).filter(({ request }) => new URL(request.url).pathname === `/api/${path}`).map(bodyOf)
    const shown = bodies("conversations.history").flatMap((body) => PAGE_SCHEMA.parse(body).messages.map((one) => FILES_SCHEMA.parse(one)))
    const texts = shown.map(({ text }) => text ?? "")
    const refusals = [onlyOf(WRITTEN.refused), onlyOf(WRITTEN.rateLimited)].map((exchange) => REFUSAL_SCHEMA.parse(bodyOf(exchange)))

    expect(WRITTEN.planted).toEqual([IN_WORKSPACE, IN_MISFITS, IN_REFUSALS])
    const shownBy = bodies("users.list").flatMap((body) => PEOPLE_SCHEMA.parse(body).members.map(({ profile }) => profile.display_name))
    expect(shownBy.some((name) => name.includes(IN_WORKSPACE))).toBe(true)
    expect(bodies("conversations.info").map((body) => CHANNEL_SCHEMA.parse(body).channel.name)).toEqual([IN_WORKSPACE])
    expect(shown.some(({ files = [] }) => files.some(({ title }) => title.includes(IN_WORKSPACE)))).toBe(true)
    expect(texts.some((text) => text.startsWith(IN_WORKSPACE))).toBe(true)
    expect(texts.some((text) => text.indexOf(IN_WORKSPACE) > 0)).toBe(true)
    for (const { response_metadata: said } of refusals) expect(said.messages.join(" ")).toContain(IN_REFUSALS)
    expect(onlyOf(WRITTEN.wrongPage).response.body).toContain(IN_MISFITS)
  })

  test("says it was written from Slack's reference, from what and on which day", () => {
    expect(WRITTEN.origin).toEqual({
      how: "written",
      from: [
        "https://docs.slack.dev/reference/methods/auth.test",
        "https://docs.slack.dev/reference/methods/users.conversations",
        "https://docs.slack.dev/reference/methods/conversations.info",
        "https://docs.slack.dev/reference/methods/conversations.history",
        "https://docs.slack.dev/reference/methods/conversations.replies",
        "https://docs.slack.dev/reference/methods/users.info",
        "https://docs.slack.dev/reference/methods/users.list",
        "https://docs.slack.dev/apis/web-api/pagination",
        "https://docs.slack.dev/apis/web-api/rate-limits"
      ],
      read: "2026-12-06"
    })
    expect(WRITTEN.config).toEqual({ containers: [READ], since: null, options: { pageSize: 2 } })
  })
})
