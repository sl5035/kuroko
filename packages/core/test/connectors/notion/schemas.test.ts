import { describe, expect, test } from "vitest"
import type { z } from "zod"
import {
  blockSchema,
  dataSourceSchema,
  errorSchema,
  listSchema,
  markdownSchema,
  meSchema,
  pageSchema,
  parentSchema,
  titleOf,
  userSchema,
  type NotionPage,
  type NotionUser,
  type Parent
} from "../../../src/connectors/notion/schemas"
import { readItems } from "../../../src/connectors/transport"
import {
  BOT,
  blockReply,
  dashed,
  dataSourceReply,
  errorReply,
  HANDBOOK,
  listReply,
  markdownReply,
  MAYA,
  meReply,
  pageReply,
  personReply,
  PRIYA,
  RELEASE,
  richText,
  ROADMAP,
  ROADMAP_ROWS,
  ROW,
  rowReply,
  TOGGLE,
  UNDER_ROADMAP,
  underBlock,
  underPage,
  UNNAMED
} from "./support"

const RELEASE_PAGE = pageReply(RELEASE, "Release process", underPage(HANDBOOK))

/** Where a value does not fit a schema, as the connector tells a misfit; undefined for a value that fits. */
function misfitAt(schema: z.ZodType, value: unknown): string | undefined {
  return readItems([value], schema).misfits[0]?.path
}

/** The value with a member more in every object it holds, as a reply has them the day Notion's API grows. */
function grown(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(grown)
  if (typeof value !== "object" || value === null) return value
  return { ...Object.fromEntries(Object.entries(value).map(([name, member]) => [name, grown(member)])), something_new: 1 }
}

/** The reply without one of its members. */
function without(reply: object, member: string): object {
  return Object.fromEntries(Object.entries(reply).filter(([name]) => name !== member))
}

describe("the reading of Notion's replies", () => {
  test("reads a page's ids, which Notion writes dashed, in the one form Kuroko keeps", () => {
    const read: NotionPage = {
      id: RELEASE,
      created_time: "2026-10-10T08:00:00.000Z",
      last_edited_time: "2026-10-10T09:00:00.000Z",
      created_by: { id: MAYA },
      last_edited_by: { id: PRIYA },
      parent: { type: "page", id: HANDBOOK },
      in_trash: false,
      url: `https://app.notion.com/p/Release-process-${RELEASE}`,
      properties: { title: { id: "title", type: "title", title: richText("Release process") } }
    }

    expect(RELEASE_PAGE).toMatchObject({ id: "cc779203-dfbb-4f90-9197-3e6246c7f87e", parent: { page_id: dashed(HANDBOOK) } })
    expect(RELEASE_PAGE).toMatchObject({ created_by: { id: dashed(MAYA) }, last_edited_by: { id: dashed(PRIYA) } })
    expect(pageSchema.parse(RELEASE_PAGE)).toStrictEqual(read)
  })

  test("lets through a member Notion adds at any level, and hands on a page's properties and a list's results as they came", () => {
    const replies: readonly (readonly [z.ZodType, unknown])[] = [
      [parentSchema, UNDER_ROADMAP],
      [parentSchema, { type: "agent_id", agent_id: dashed(BOT) }],
      [userSchema, personReply(MAYA, "Maya Okafor", "maya.okafor@example.test")],
      [meSchema, meReply("person")],
      [meSchema, meReply("workspace")],
      [markdownSchema, { ...markdownReply(RELEASE, "Releases go out on Tuesdays."), unknown_block_ids: [dashed(TOGGLE)] }],
      [dataSourceSchema, dataSourceReply(ROADMAP_ROWS, ROADMAP, underPage(HANDBOOK))],
      [blockSchema, blockReply(TOGGLE, underPage(HANDBOOK))],
      [
        errorSchema,
        errorReply(429, "rate_limited", "You have been rate limited.", { rate_limit_reason: "workspace_limit", retry_after: "7" })
      ]
    ]
    const row = rowReply(ROW, "Ledger export", { Notes: { id: "a%3Bb", type: "rich_text", rich_text: richText("Due before the audit") } })
    const list = listReply([RELEASE_PAGE, row], "next-page")

    expect(replies.map(([schema, reply]) => schema.parse(grown(reply)))).toEqual(replies.map(([schema, reply]) => schema.parse(reply)))
    expect(pageSchema.parse(grown(row))).toEqual({ ...pageSchema.parse(row), properties: grown(row.properties) })
    expect(listSchema.parse(grown(list))).toEqual({ ...listSchema.parse(list), results: grown(list.results) })
  })

  test("refuses a page without in_trash, or whose id is no id, naming the member", () => {
    expect(misfitAt(pageSchema, without(RELEASE_PAGE, "in_trash"))).toBe("in_trash")
    expect(misfitAt(pageSchema, { ...RELEASE_PAGE, id: "me" })).toBe("id")
  })

  test("tells a page in the trash by in_trash alone, never by archived, which Notion's version of 2026-03-11 removed", () => {
    const archived = pageSchema.parse({ ...RELEASE_PAGE, archived: true, in_trash: false })

    expect(archived.in_trash).toBe(false)
    expect(Object.keys(archived)).not.toContain("archived")
    expect(pageSchema.parse({ ...RELEASE_PAGE, archived: false, in_trash: true }).in_trash).toBe(true)
  })

  test("reads each kind of parent a read follows, and any other kind as other", () => {
    const written = [
      { type: "workspace", workspace: true },
      underPage(HANDBOOK),
      UNDER_ROADMAP,
      underBlock(TOGGLE),
      { type: "agent_id", agent_id: dashed(BOT) },
      { type: "database_id", database_id: dashed(ROADMAP) },
      { type: "team_id" }
    ]
    const read: Parent[] = [
      { type: "workspace" },
      { type: "page", id: HANDBOOK },
      { type: "data_source", id: ROADMAP_ROWS },
      { type: "block", id: TOGGLE },
      { type: "other" },
      { type: "other" },
      { type: "other" }
    ]

    expect(written.map((parent) => parentSchema.parse(parent))).toStrictEqual(read)
    // A page of an agent's instructions lies in no page a read follows.
    expect(pageSchema.parse({ ...RELEASE_PAGE, parent: written[4] }).parent).toStrictEqual({ type: "other" })
  })

  test("refuses a parent of a kind a read follows whose id is missing or no id, its database's among them", () => {
    const refused = [
      { type: "page_id", page_id: "me" },
      { type: "page_id" },
      { type: "block_id", block_id: `${dashed(TOGGLE)}0` },
      { ...UNDER_ROADMAP, data_source_id: "me" },
      { ...UNDER_ROADMAP, database_id: "me" },
      without(UNDER_ROADMAP, "database_id"),
      { workspace: true },
      { type: 7 },
      "workspace"
    ]

    expect(refused.map((parent) => misfitAt(parentSchema, parent))).toEqual(refused.map(() => "(root)"))
    expect(misfitAt(pageSchema, { ...RELEASE_PAGE, parent: refused[0] })).toBe("parent")
  })

  test("reads a page's times, in any zone, into the form every time has, and refuses one that names no zone or no day", () => {
    const zoned = { ...RELEASE_PAGE, created_time: "2026-10-10T10:00:00+02:00", last_edited_time: "2026-10-10T09:00:00Z" }

    expect(pageSchema.parse(zoned)).toMatchObject({
      created_time: "2026-10-10T08:00:00.000Z",
      last_edited_time: "2026-10-10T09:00:00.000Z"
    })
    expect(misfitAt(pageSchema, { ...RELEASE_PAGE, last_edited_time: "2026-10-10T09:00:00.000" })).toBe("last_edited_time")
    expect(misfitAt(pageSchema, { ...RELEASE_PAGE, created_time: "2026-02-30T08:00:00.000Z" })).toBe("created_time")
  })

  test("reads where a block and a data source's database lie, and whether each is in the trash", () => {
    const toggle = blockReply(TOGGLE, underPage(HANDBOOK))
    const rows = dataSourceReply(ROADMAP_ROWS, ROADMAP, underBlock(TOGGLE))

    expect(blockSchema.parse(toggle)).toStrictEqual({ id: TOGGLE, parent: { type: "page", id: HANDBOOK }, in_trash: false })
    expect(blockSchema.parse({ ...toggle, in_trash: true }).in_trash).toBe(true)
    expect(dataSourceSchema.parse(rows)).toStrictEqual({
      id: ROADMAP_ROWS,
      database_parent: { type: "block", id: TOGGLE },
      in_trash: false
    })
    expect(dataSourceSchema.parse({ ...rows, in_trash: true }).in_trash).toBe(true)
    expect([misfitAt(blockSchema, without(toggle, "in_trash")), misfitAt(dataSourceSchema, without(rows, "database_parent"))]).toEqual([
      "in_trash",
      "database_parent"
    ])
  })

  test("reads a person, also one whose name is null or whose email Notion does not give, and a bot", () => {
    const maya: NotionUser = { id: MAYA, type: "person", name: "Maya Okafor", person: { email: "maya.okafor@example.test" } }

    expect(userSchema.parse(personReply(MAYA, "Maya Okafor", "maya.okafor@example.test"))).toStrictEqual(maya)
    expect(userSchema.parse(personReply(UNNAMED, null))).toStrictEqual({ id: UNNAMED, type: "person", name: null, person: {} })
    expect(userSchema.parse({ ...personReply(UNNAMED, null), person: { email: null } }).person).toStrictEqual({ email: null })
    expect(userSchema.parse(meReply("workspace"))).toStrictEqual({ id: BOT, type: "bot", name: "Handbook reader" })
    expect(misfitAt(userSchema, without(personReply(UNNAMED, null), "name"))).toBe("name")
  })

  test("reads who a token acts as: a personal token's bot and the person who owns it, or a connection's bot", () => {
    const bot = { id: BOT, type: "bot", name: "Handbook reader" }
    // Notion may name a token's owner by their id alone, and a workspace by no name.
    const bare = {
      ...meReply("person"),
      bot: { owner: { type: "user", user: { object: "user", id: dashed(MAYA) } }, workspace_name: null }
    }

    expect(meSchema.parse(meReply("person"))).toStrictEqual({
      ...bot,
      bot: { owner: { type: "user", user: { id: MAYA, name: "Maya Okafor" } }, workspace_name: "Tallybrook" }
    })
    expect(meSchema.parse(meReply("workspace"))).toStrictEqual({
      ...bot,
      bot: { owner: { type: "workspace" }, workspace_name: "Tallybrook" }
    })
    expect(meSchema.parse(bare).bot).toStrictEqual({ owner: { type: "user", user: { id: MAYA } }, workspace_name: null })
    expect(misfitAt(meSchema, { ...meReply("workspace"), bot: {} })).toBe("bot.owner")
  })

  test("reads a list with where it goes on and whether Notion cut it short, its results left as they came", () => {
    const list = listReply([RELEASE_PAGE, "no page at all"], "next-page")
    const cut = { ...listReply([]), request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" } }

    expect(listSchema.parse(list)).toStrictEqual({
      results: [RELEASE_PAGE, "no page at all"],
      next_cursor: "next-page",
      has_more: true,
      request_status: { type: "complete" }
    })
    expect(listSchema.parse(cut).request_status).toStrictEqual({ type: "incomplete" })
    expect(listSchema.parse(without(listReply([]), "request_status"))).toStrictEqual({ results: [], next_cursor: null, has_more: false })
    expect([
      misfitAt(listSchema, { ...list, results: "no list" }),
      misfitAt(listSchema, { ...list, next_cursor: "" }),
      misfitAt(listSchema, without(list, "has_more"))
    ]).toEqual(["results", "next_cursor", "has_more"])
  })

  test("reads a page's Markdown, and the ids of the blocks Notion could not load", () => {
    const markdown = `# Release process\n\n<unknown url="https://app.notion.com/p/${HANDBOOK}#${TOGGLE}" alt="toggle"/>`
    const cut = { ...markdownReply(RELEASE, markdown), truncated: true, unknown_block_ids: [dashed(TOGGLE)] }

    expect(markdownSchema.parse(cut)).toStrictEqual({ id: RELEASE, markdown, truncated: true, unknown_block_ids: [TOGGLE] })
    expect(misfitAt(markdownSchema, without(markdownReply(RELEASE, markdown), "truncated"))).toBe("truncated")
  })

  test("reads what a failure says: its code, and the limit a limited request was held to", () => {
    const blocked = errorReply(429, "rate_limited", "This connection's API access has been restricted.", {
      rate_limit_reason: "public_api_request_blocked",
      retry_after: "7"
    })
    const unavailable = errorReply(503, "service_unavailable", "Notion is unavailable.", { retry_guidance: "safe_to_retry" })

    expect(errorSchema.parse(blocked)).toStrictEqual({
      code: "rate_limited",
      additional_data: { rate_limit_reason: "public_api_request_blocked" }
    })
    expect(errorSchema.parse(errorReply(404, "object_not_found", "Could not find page."))).toStrictEqual({ code: "object_not_found" })
    expect(errorSchema.parse(unavailable)).toStrictEqual({ code: "service_unavailable", additional_data: {} })
    expect(misfitAt(errorSchema, without(blocked, "code"))).toBe("code")
  })

  test("refuses every id it reads that is no id, naming where", () => {
    const misfits = [
      misfitAt(pageSchema, { ...RELEASE_PAGE, created_by: { object: "user", id: "me" } }),
      misfitAt(pageSchema, { ...RELEASE_PAGE, last_edited_by: { object: "user", id: PRIYA.slice(1) } }),
      misfitAt(userSchema, { ...personReply(MAYA, "Maya Okafor"), id: "me" }),
      misfitAt(meSchema, { ...meReply("person"), id: "me" }),
      misfitAt(meSchema, { ...meReply("person"), bot: { owner: { type: "user", user: { object: "user", id: "me" } } } }),
      misfitAt(markdownSchema, { ...markdownReply(RELEASE, ""), id: "me" }),
      misfitAt(markdownSchema, { ...markdownReply(RELEASE, ""), unknown_block_ids: [dashed(TOGGLE), "me"] }),
      misfitAt(dataSourceSchema, { ...dataSourceReply(ROADMAP_ROWS, ROADMAP, underPage(HANDBOOK)), id: "me" }),
      misfitAt(dataSourceSchema, dataSourceReply(ROADMAP_ROWS, ROADMAP, { type: "page_id", page_id: "me" })),
      misfitAt(blockSchema, { ...blockReply(TOGGLE, underPage(HANDBOOK)), id: "me" }),
      misfitAt(blockSchema, blockReply(TOGGLE, { type: "block_id", block_id: "me" }))
    ]

    expect(misfits).toEqual([
      "created_by.id",
      "last_edited_by.id",
      "id",
      "id",
      "bot.owner.user.id",
      "id",
      "unknown_block_ids.1",
      "id",
      "database_parent",
      "id",
      "parent"
    ])
  })

  test("gives the plain text of a page's title, whatever its property is named, and nothing for an empty one", () => {
    const status = { id: "Z%3ClH", type: "status", status: { id: "in-progress", name: "In progress", color: "blue" } }
    const notes = { id: "a%3Bb", type: "rich_text", rich_text: richText("Due before the audit") }
    const row = pageSchema.parse(rowReply(ROW, "Ledger export", { Status: status, Notes: notes }))
    const twoRuns = { title: { id: "title", type: "title", title: [...richText("Release "), ...richText("process")] } }

    expect(Object.keys(row.properties)).toEqual(["Status", "Notes", "Name"])
    expect(titleOf(row)).toBe("Ledger export")
    expect(titleOf(pageSchema.parse({ ...RELEASE_PAGE, properties: twoRuns }))).toBe("Release process")
    expect(titleOf(pageSchema.parse(pageReply(RELEASE, "", underPage(HANDBOOK))))).toBe("")
    expect(titleOf(pageSchema.parse({ ...RELEASE_PAGE, properties: { Notes: notes } }))).toBe("")
  })
})
