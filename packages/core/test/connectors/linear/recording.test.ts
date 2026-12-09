import { Kind, parse } from "graphql"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import type { SourceEvent } from "../../../src/connectors/contract"
import { HISTORY_SIZE, QUERIES } from "../../../src/connectors/linear/queries"
import { commentIdSchema, commentSchema, issueSchema } from "../../../src/connectors/linear/schemas"
import { allowSource, CONNECTORS } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import {
  answerLinear,
  createTestPlatform,
  FakeClock,
  loadRecordedSource,
  type LinearMoment,
  type RecordedExchange
} from "../../../src/testing/index"
import { NEVER, subjectOn } from "./scripted"
import { replyMisfits } from "./support"
import { WORKED_EVENTS } from "./worked"

type QueryName = keyof typeof QUERIES

/** One exchange the file holds, as these tests read it: the query its request names, what it sends, and its reply's body as JSON. */
interface Held {
  name: string
  query: string
  variables: Record<string, unknown>
  exchange: RecordedExchange
  reply: Record<string, unknown>
}

const RECORDED = loadRecordedSource("linear", "written")
const GRAPHQL = "https://api.linear.app/graphql"
// The texts the file plants: in the workspace, in the item and the page that do not fit, and in what the two refusals say.
const IN_WORKSPACE = "wren-lattice"
const IN_MISFITS = "sorrel-anchor"
const IN_REFUSALS = "marrow-kestrel"
// The lists that are read page by page, each by its query, with the member of the reply's data that holds it.
const PAGED: Readonly<Partial<Record<string, string>>> = {
  Issues: "issues",
  Comments: "comments",
  Projects: "projects",
  Users: "users",
  IssueIds: "issues",
  CommentIds: "comments",
  ProjectIds: "projects"
}

// What every request of the connector holds: a query's whole text, and its variables.
const SENT_SCHEMA = z.object({ query: z.string(), variables: z.record(z.string(), z.unknown()) })
const MEMBERS_SCHEMA = z.record(z.string(), z.unknown())
// A list of a reply: its items as they came, and whether it says that it goes on.
const LIST_SCHEMA = z.object({ nodes: z.array(z.unknown()), pageInfo: z.object({ hasNextPage: z.boolean() }) })
// What a refusal says: the code of its first error, and the two messages that a careless client would repeat.
const REFUSAL_SCHEMA = z.object({
  errors: z.tuple([z.object({ message: z.string(), extensions: z.object({ code: z.string(), userPresentableMessage: z.string() }) })])
})

// What the stand-in answered, by the moment it answered from: a sync and a check, then the listings and the reads by id.
const SYNCED = [...heldIn(RECORDED.exchanges), ...heldIn(RECORDED.credential?.exchanges)]
const ASKED_AFTER = [...heldIn(RECORDED.listing?.exchanges), ...heldIn(RECORDED.fetched?.exchanges)]
const ANSWERED = [...SYNCED, ...ASKED_AFTER]
// The four failures that are staged by hand: the two replies that refuse, and the item and the page that do not fit.
const REFUSED = heldIn(RECORDED.refused?.exchanges)
const LIMITED = heldIn(RECORDED.rateLimited?.exchanges)
const MISFITS = [...heldIn(RECORDED.wrongItem?.exchanges), ...heldIn(RECORDED.wrongPage?.exchanges)]
const ALL = [...ANSWERED, ...REFUSED, ...LIMITED, ...MISFITS]

/** An id of the made-up workspace, by the three digits that tell it from the others. */
function id(last: string): string {
  return `5b0e4d1c-0000-4000-8000-000000000${last}`
}

/** The exchanges of one part of the file. A query's name is the word after `query` at the start of its text. */
function heldIn(exchanges: RecordedExchange[] = []): Held[] {
  return exchanges.map((exchange) => {
    const { query, variables } = SENT_SCHEMA.parse(JSON.parse(exchange.request.body ?? ""))
    const reply = MEMBERS_SCHEMA.parse(JSON.parse(exchange.response.body ?? ""))
    return { name: /^query (\w+)/.exec(query)?.[1] ?? "", query, variables, exchange, reply }
  })
}

/** What a reply's data holds under one of its members. */
function under(reply: Record<string, unknown>, field: string): unknown {
  return MEMBERS_SCHEMA.parse(reply.data)[field]
}

/** Every item that the replies the stand-in gave to a query hold in a list, each read by a schema. */
function itemsOf<Item>(name: QueryName, field: string, schema: z.ZodType<Item>): Item[] {
  const lists = ANSWERED.filter((one) => one.name === name).map(({ reply }) => LIST_SCHEMA.parse(under(reply, field)))
  return lists.flatMap(({ nodes }) => nodes.map((node) => schema.parse(node)))
}

/** The names of the variables a query's text declares, in their order. */
function declaredBy(query: string): string[] {
  const operation = parse(query).definitions.find((one) => one.kind === Kind.OPERATION_DEFINITION)
  return (operation?.variableDefinitions ?? []).map(({ variable }) => variable.name.value)
}

describe("the responses written for the Linear connector", () => {
  test("every recorded request carries one of the connector's queries, to the letter", () => {
    expect(ALL.length).toBeGreaterThan(0)
    for (const { name, query, exchange } of ALL) {
      const stale = `the recorded request of ${name} no longer holds the query's text: the file is written again when a query changes`
      expect([exchange.request.method, exchange.request.url]).toEqual(["POST", GRAPHQL])
      expect(query, stale).toBe(Object.values(QUERIES).find((one) => one.name === name)?.text)
    }
  })

  test("sends every one of the nineteen queries", () => {
    expect([...new Set(ALL.map(({ name }) => name))].sort()).toEqual(Object.keys(QUERIES).sort())
    expect(Object.keys(QUERIES)).toHaveLength(19)
  })

  test("sends every recorded query the variables it declares, in the order declared", () => {
    for (const { query, variables } of ALL) expect(Object.keys(variables)).toEqual(declaredBy(query))
  })

  test("every recorded reply fits Linear's published schema for the query that asked for it", () => {
    for (const { query, reply } of ANSWERED) expect(replyMisfits(query, reply.data)).toEqual([])
  })

  test("holds one member no query asks for", () => {
    const members = ALL.map(({ name, reply }) => `${name}: ${Object.keys(reply).join(" ")}`)

    // Beside its data: inside it, a reply is held to what its query asks for by the test of Linear's schema.
    expect(members.filter((one) => !one.endsWith(": data") && !one.endsWith(": errors"))).toEqual(["Viewer: data extensions"])
    expect([...REFUSED, ...LIMITED].map(({ reply }) => Object.keys(reply))).toEqual([["errors"], ["errors"]])
  })

  test("is what the made-up workspace answers", () => {
    const answers = (held: Held[], moment: LinearMoment): void => {
      expect(held.length).toBeGreaterThan(0)
      for (const { exchange } of held) expect(exchange.response).toEqual(answerLinear(exchange.request.body ?? "", moment))
    }

    // A sync and a check find the workspace as it was; a listing and a read by id find it after the removals only asking shows.
    answers(SYNCED, "before")
    answers(ASKED_AFTER, "after")
  })

  test("breaks one item of a page and one page, and leaves the rest of both as the made-up workspace answers", () => {
    const [item, page] = MISFITS
    if (item === undefined || page === undefined) throw new Error("the file stages no item, or no page, that does not fit")
    const answered = ({ exchange }: Held, field: string): Record<string, unknown> => {
      const { status, headers, body } = answerLinear(exchange.request.body ?? "", "before")
      expect([exchange.response.status, exchange.response.headers]).toEqual([status, headers])
      return MEMBERS_SCHEMA.parse(under(MEMBERS_SCHEMA.parse(JSON.parse(body)), field))
    }
    const issues = answered(item, "issues")
    const nodes = z.array(MEMBERS_SCHEMA).parse(issues.nodes)
    const misfit = { ...nodes.at(-1), identifier: 14, title: `Show the ${IN_MISFITS} number on the receipt` }

    expect(MISFITS.map(({ name }) => name)).toEqual(["Issues", "Comments"])
    // ENG-3, the last of its page, with a number where its key belongs; and a page with a text where its comments belong.
    expect(under(item.reply, "issues")).toEqual({ ...issues, nodes: [...nodes.slice(0, -1), misfit] })
    expect(under(page.reply, "comments")).toEqual({ ...answered(page, "comments"), nodes: IN_MISFITS })
  })

  test("holds a bot's comment, a rate limit and a trashed issue", () => {
    const comments = itemsOf("Comments", "comments", commentSchema)
    const [limit] = LIMITED
    const trashed = itemsOf("Issues", "issues", issueSchema).filter((issue) => issue.trashed === true)

    // Linear marks a bot's comment in two ways: its author is an app's user, or a bot is credited and no outside person is named.
    expect(comments.some(({ user }) => user?.app === true)).toBe(true)
    expect(comments.some(({ user, botActor, externalUser }) => user === null && botActor !== null && externalUser === null)).toBe(true)
    expect([limit?.exchange.response.status, limit?.exchange.response.headers?.["retry-after"]]).toEqual([429, "60"])
    expect(REFUSAL_SCHEMA.parse(limit?.reply).errors[0].extensions.code).toBe("RATELIMITED")
    expect([...new Set(trashed.map((issue) => issue.id))]).toEqual([id("405")])
    expect(RECORDED.deleted).toEqual([{ source: "linear", objectId: `issue:${id("405")}` }])
  })

  test("holds a comment on the trashed issue, which no list of the file names", () => {
    const onTrashed = itemsOf("Comments", "comments", commentSchema).filter((comment) => comment.issue.trashed === true)
    const listed = itemsOf("CommentIds", "comments", commentIdSchema).filter((comment) => comment.id === id("507"))
    const { live = [], deleted = [], hidden = [] } = RECORDED.fetched ?? {}
    const named = [...RECORDED.holds, ...live, ...deleted, ...hidden].map(({ objectId }) => objectId)

    expect([...new Set(onTrashed.map((comment) => comment.id))]).toEqual([id("507")])
    expect(named).not.toContain(`comment:${id("507")}`)
    // Linear's own page of ids holds the comment, and says of its issue what keeps a connector from naming it.
    expect(listed.map((comment) => comment.issue.trashed)).toEqual([true])
  })

  test("holds a comment whose version is not its creation", () => {
    const edited = itemsOf("Comments", "comments", commentSchema).filter((comment) => comment.id === id("501"))

    expect(RECORDED.holds).toContainEqual({ source: "linear", objectId: `comment:${id("501")}`, sourceVersion: "2026-10-02T10:30:00.000Z" })
    expect(edited.length).toBeGreaterThan(0)
    for (const { createdAt, updatedAt } of edited) {
      expect([createdAt, updatedAt]).toEqual(["2026-10-02T10:25:00.000Z", "2026-10-02T10:30:00.000Z"])
    }
  })

  test("plants a text in what each refusal says", () => {
    expect([...REFUSED, ...LIMITED].map(({ exchange }) => exchange.response.status)).toEqual([401, 429])
    for (const { reply } of [...REFUSED, ...LIMITED]) {
      const [{ message, extensions }] = REFUSAL_SCHEMA.parse(reply).errors

      expect(message).toContain(IN_REFUSALS)
      expect(extensions.userPresentableMessage).toContain(IN_REFUSALS)
    }
    expect(RECORDED.planted).toEqual([IN_WORKSPACE, IN_MISFITS, IN_REFUSALS])
  })

  test("plants a text in a title, in a name and at the beginning of a text, beside the middle of one", () => {
    const issues = itemsOf("Issues", "issues", issueSchema)
    const teams = itemsOf("Viewer", "teams", z.object({ name: z.string() }))

    expect(issues.some(({ title }) => title.includes(IN_WORKSPACE))).toBe(true)
    expect(teams.some(({ name }) => name.includes(IN_WORKSPACE))).toBe(true)
    expect(issues.some(({ description }) => description?.startsWith(IN_WORKSPACE))).toBe(true)
    expect(issues.some(({ description }) => (description?.indexOf(IN_WORKSPACE) ?? -1) > 0)).toBe(true)
  })

  test("says of no page of items that it has a next one while it holds fewer than were asked for", () => {
    const goingOn = ANSWERED.flatMap(({ name, variables, reply }) => {
      const field = PAGED[name]
      const page = field === undefined ? undefined : LIST_SCHEMA.parse(under(reply, field))
      return page?.pageInfo.hasNextPage === true ? [{ name, held: page.nodes.length, first: variables.first }] : []
    })

    expect(goingOn.length).toBeGreaterThan(0)
    expect(goingOn.filter(({ held, first }) => held !== first)).toEqual([])
  })

  test("the one short page is the long history's first", () => {
    const issues = [...itemsOf("Issues", "issues", issueSchema), ...itemsOf("IssuesByIds", "issues", issueSchema)]
    const goingOn = issues.filter(({ history }) => history.pageInfo.hasNextPage)

    expect([...new Set(goingOn.map((issue) => issue.id))]).toEqual([id("404")])
    for (const { history } of goingOn) expect(history.nodes.length).toBeLessThan(HISTORY_SIZE)
  })

  test("says that an object is gone by id which changed after the moment inside the recording", () => {
    const moved = `issue:${id("408")}`
    const version = RECORDED.holds.find(({ objectId }) => objectId === moved)?.sourceVersion ?? ""

    expect(RECORDED.fetched?.hidden).toContainEqual({ source: "linear", objectId: moved })
    // The suite asks by id on a clock that stands at that moment: a reading timed by that clock stores this removal behind the
    // version, and leaves the object live.
    expect(version > RECORDED.during).toBe(true)
  })

  test("yields from the written file the events worked out by hand", async () => {
    const allowList = createAllowList()
    allowSource(allowList, CONNECTORS.linear, undefined)
    const platform = createTestPlatform({ clock: new FakeClock(Date.parse(RECORDED.at)), allowList, recordings: RECORDED.exchanges })
    const connector = subjectOn(RECORDED).build(platform)
    const events: SourceEvent[] = []
    for (const stream of await connector.streams()) {
      for await (const batch of connector.sync(stream, null, { end: RECORDED.at }, NEVER)) events.push(...batch.events)
    }

    expect(events).toHaveLength(RECORDED.holds.length)
    // Compared strictly, each with the one event of its object: a reply, the names looked up for it and the mapping, together.
    for (const worked of Object.values(WORKED_EVENTS)) {
      expect(events.filter(({ objectId }) => objectId === worked.objectId)).toStrictEqual([worked])
    }
  })

  test("says it was written from Linear's reference, from what and on which day", () => {
    expect(RECORDED.origin).toEqual({
      how: "written",
      from: [
        "https://linear.app/developers/graphql",
        "https://linear.app/developers/pagination",
        "https://linear.app/developers/rate-limiting",
        "Linear's schema.graphql, @linear/sdk 104.1.0"
      ],
      read: "2026-12-06"
    })
  })

  test("names only made-up people", () => {
    const addresses = ALL.flatMap(({ exchange }) =>
      [...(exchange.response.body ?? "").matchAll(/"email":"([^"]*)"/g)].map((match) => match[1])
    )

    expect(addresses.length).toBeGreaterThan(0)
    expect(addresses.filter((address) => !/^[a-z-]+@example\.test$/.test(address ?? ""))).toEqual([])
  })
})
