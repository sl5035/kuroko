import fs from "node:fs"
import path from "node:path"
import { z } from "zod"
import type { Connector, Cursor, IdPage, ItemRef } from "../../../src/connectors/contract"
import { editedRowsBody, rowsBody, searchBody } from "../../../src/connectors/notion/bodies"
import { readOf, type NotionRead } from "../../../src/connectors/notion/client"
import { PAGE_SIZE } from "../../../src/connectors/notion/stream"
import { allowSource, CONNECTORS, createConnector } from "../../../src/connectors/registry"
import { createAllowList, type Http } from "../../../src/platform/http"
import {
  createTestPlatform,
  FakeClock,
  recordedSourceFileSchema,
  recordedSourcePath,
  UnrecordedRequestError,
  type ConnectorSubject,
  type LoadedRecordedSource,
  type RecordedSourceFile
} from "../../../src/testing/index"
import { outcomes, PASSED } from "../../testing/support"
import {
  AT_TOP,
  dashed,
  databaseTag,
  errorReply,
  HANDBOOK,
  listReply,
  markdownReply,
  NEVER,
  personReply,
  queryPath,
  RELEASE,
  richText,
  subpage,
  TOKEN,
  underBlock,
  underPage
} from "./support"
import {
  AT,
  DATABASES,
  DURING,
  INCIDENTS,
  PAGES,
  PEOPLE,
  REPLIED,
  RETIRED,
  SAID,
  SECOND_ROW,
  TOKEN_BOT,
  VENDOR,
  WORKSPACE,
  WRITTEN,
  type Block,
  type Database,
  type Page,
  type Person,
  type RowValues
} from "./workspace"

// Writes fixtures/recordings/notion/written.json. No test runs it: after a change to a request of the connector or to the
// made-up workspace, run `pnpm exec tsx packages/core/test/connectors/notion/writeRecording.ts` from the repository's root.

/** One exchange as the file holds it. */
type Exchange = NonNullable<RecordedSourceFile["exchanges"]>[number]
/** A reply as the file holds it. */
type Reply = Exchange["response"]
/** A version as the file names one. */
type Version = RecordedSourceFile["holds"][number]
/** The workspace as the reads of the recording find it, or as asking by id finds it once the removals were made. */
type Moment = "before" | "after"
/** What a request asks beside its method and its path. */
interface Asked {
  query: string
  body: string
}

/** The parts of the file that hold what the workspace answered: the recording, which every read plays, and two staged sections. */
type Part = "exchanges" | "listing" | "fetched"

/** What the reads asked, part by part: each request in the order first asked, as many times as one read asked it at most. */
interface Learnt {
  parts: Record<Part, Exchange[]>
  /** How many times one read asked a request at most, by its part, its method, its address and its body. */
  most: Map<string, number>
}

const SOURCE = "notion"
const API = "https://api.notion.com"
/** The handbook alone is chosen; two results a page make so small a workspace span several batches and a listing several pages. */
const CONFIG = { containers: [HANDBOOK], since: null, options: { pageSize: 2 } }
/** The time between two syncs of the shared suite, which polls a minute after it first read. */
const BETWEEN_SYNCS_MS = 60_000
/** What the limited reply asks to be waited, in seconds, from its arrival. */
const RETRY_AFTER = 7
/** How long after a page's last edit by Notion's clock a read takes it: Notion may keep two edits of one minute under one time. */
const QUIET_MS = 90_000
/** The pages of Notion's reference the replies are written from, as they were read on that day. */
const REFERENCE = {
  from: [
    "https://developers.notion.com/reference/get-self",
    "https://developers.notion.com/reference/get-user",
    "https://developers.notion.com/reference/post-search",
    "https://developers.notion.com/reference/retrieve-a-data-source",
    "https://developers.notion.com/reference/query-a-data-source",
    "https://developers.notion.com/reference/retrieve-a-page",
    "https://developers.notion.com/reference/page",
    "https://developers.notion.com/reference/page-property-values",
    "https://developers.notion.com/reference/parent-object",
    "https://developers.notion.com/reference/retrieve-page-markdown",
    "https://developers.notion.com/reference/retrieve-a-block",
    "https://developers.notion.com/reference/status-codes",
    "https://developers.notion.com/reference/request-limits",
    "https://developers.notion.com/guides/data-apis/notion-flavored-markdown",
    "https://developers.notion.com/guides/get-started/upgrade-guide-2026-12-01"
  ],
  read: "2026-12-06"
}
/** A database's columns beside its title, each by the id and the type Notion gives it: a row's values carry the same. */
const COLUMNS = {
  Status: { id: "%3FsWH", type: "status" },
  Owner: { id: "ownR", type: "people" },
  "Due date": { id: "M%3BBw", type: "date" },
  Done: { id: "done", type: "checkbox" },
  ID: { id: "uniq", type: "unique_id" }
} as const
/** The options of a database's status column, each with the id and the colour Notion gives it. */
const STATUSES: Readonly<Record<RowValues["status"], { id: string; color: string }>> = {
  "Not started": { id: "86ddb6ec-0627-47f8-800d-b65afd28be13", color: "default" },
  "In progress": { id: "4b1e7c3a-9d2f-4e6b-8a5c-1f0e9d8c7b6a", color: "blue" },
  Done: { id: "e2c4a6b8-1d3f-4a5c-9e7b-0f2d4c6a8e1b", color: "green" }
}

/** The page of that id. The workspace holds every page, person and data source a read asks for: any other is the script's mistake. */
function pageOf(id: string): Page {
  const page = PAGES.find((one) => one.id === id)
  if (page === undefined) throw new Error(`the made-up workspace holds no page ${id}`)
  return page
}

function personOf(id: string): Person {
  const person = PEOPLE.find((one) => one.id === id)
  if (person === undefined) throw new Error(`the made-up workspace holds no person ${id}`)
  return person
}

function databaseOf(dataSource: string): Database {
  const database = DATABASES.find((one) => one.dataSource === dataSource)
  if (database === undefined) throw new Error(`the made-up workspace holds no data source ${dataSource}`)
  return database
}

/** A toggle by its id, and the page it lies in: the page whose content holds it. */
function toggleOf(id: string): { title: string; page: Page } | undefined {
  for (const page of PAGES) {
    for (const block of page.content)
      if (!Array.isArray(block) && "toggle" in block && block.toggle === id) return { title: block.title, page }
  }
  return undefined
}

/** Whether a page can be seen at a moment: a page put in the trash still can, by its id and in the trash's search. */
function stateOf(page: Page, moment: Moment): "live" | "trashed" | "gone" {
  if (page.trashedBefore === true) return "trashed"
  return moment === "after" ? (page.removed ?? "live") : "live"
}

/** The page a page lies in, through a block or a row's database; null for one at the top of the workspace. */
function pageAbove({ place }: Page): string | null {
  if (place === "workspace") return null
  if ("page" in place) return place.page
  if ("rowOf" in place) return databaseOf(place.rowOf).page
  const toggle = toggleOf(place.block)
  if (toggle === undefined) throw new Error(`the made-up workspace holds no block ${place.block}`)
  return toggle.page.id
}

/** Whether a page is the chosen one or lies under it. */
function underChosen(page: Page): boolean {
  for (let at: string | null = page.id; at !== null; at = pageAbove(pageOf(at))) if (at === HANDBOOK) return true
  return false
}

/** The people a page's content mentions, each once. */
function mentionsOf(page: Page): string[] {
  const runs = page.content.flatMap((block) => (Array.isArray(block) ? block : []))
  return [...new Set(runs.flatMap((run) => (typeof run === "string" ? [] : [run.mention])))]
}

/** A reply of Notion's, dated as every reply of the workspace is. */
function reply(status: number, json: unknown, headers: Record<string, string> = {}): Reply {
  return { status, headers: { "content-type": "application/json", date: REPLIED, ...headers }, json: z.json().parse(json) }
}

/** Notion's 404, for something deleted or closed to the token: it does not tell which. */
function notFound(kind: string, id: string): Reply {
  const shared = "Make sure the relevant pages and databases are shared with your connection."
  return reply(404, errorReply(404, "object_not_found", `Could not find ${kind} with ID: ${dashed(id)}. ${shared}`))
}

/** A page's link as Notion writes it: the words of its title, then its id. */
function linkOf(page: Page): string {
  return `https://app.notion.com/p/${[...page.title.split(" "), page.id].join("-")}`
}

/** Where a page lies, as Notion writes it. */
function parentOf({ place }: Page): Record<string, unknown> {
  if (place === "workspace") return AT_TOP
  if ("page" in place) return underPage(place.page)
  if ("block" in place) return underBlock(place.block)
  return { type: "data_source_id", data_source_id: dashed(place.rowOf), database_id: dashed(databaseOf(place.rowOf).id) }
}

/** A row's values in its database's columns, each as Notion answers it; none for a page that is no row. */
function columnsOf({ place, row }: Page): Record<string, unknown> {
  if (row === undefined || typeof place !== "object" || !("rowOf" in place)) return {}
  const { status, owners, due, done, number } = row
  const { prefix } = databaseOf(place.rowOf)
  return {
    Status: { ...COLUMNS.Status, status: { id: STATUSES[status].id, name: status, color: STATUSES[status].color } },
    Owner: { ...COLUMNS.Owner, people: owners.map((id) => ({ object: "user", id: dashed(id) })) },
    "Due date": { ...COLUMNS["Due date"], date: due === null ? null : { start: due.start, end: due.end, time_zone: null } },
    Done: { ...COLUMNS.Done, checkbox: done },
    ID: { ...COLUMNS.ID, unique_id: { number, prefix } }
  }
}

/**
 * A page as Notion answers for it: its every property when asked for by its id, and its title alone in a search's or a query's
 * results, as lists are answered since the version of 2026-12-01.
 */
function pageObject(page: Page, moment: Moment, whole: boolean): Record<string, unknown> {
  const title = { id: "title", type: "title", title: richText(page.title) }
  const { row } = page
  return {
    object: "page",
    id: dashed(page.id),
    created_time: page.created.at,
    last_edited_time: page.edited.at,
    created_by: { object: "user", id: dashed(page.created.by) },
    last_edited_by: { object: "user", id: dashed(page.edited.by) },
    cover: null,
    icon: null,
    parent: parentOf(page),
    in_trash: stateOf(page, moment) === "trashed",
    is_archived: row?.archived ?? false,
    is_locked: false,
    properties: row === undefined ? { title } : { ...(whole ? columnsOf(page) : {}), Name: title },
    url: linkOf(page),
    public_url: null,
    // A member Notion's reference does not name, on the chosen page's own reply: a later version may add one to any reply.
    ...(page.id === HANDBOOK && whole ? { page_width: "standard" } : {})
  }
}

/** A part of a page's content as Notion writes it at markdown_version=v2: a subpage shows while it is out of the trash and in sight. */
function blockText(block: Block, moment: Moment): string[] {
  const shown = (ids: readonly string[]): string[] =>
    ids.map(pageOf).flatMap((page) => (stateOf(page, moment) === "live" ? [subpage(page.id, page.title)] : []))
  // A person a paragraph mentions is a tag that names them by their id, dashed.
  if (Array.isArray(block))
    return [block.map((run) => (typeof run === "string" ? run : `<mention url="user://${dashed(run.mention)}" />`)).join("")]
  if ("page" in block) return shown([block.page])
  if ("database" in block) {
    const database = DATABASES.find(({ id }) => id === block.database)
    if (database === undefined) throw new Error(`the made-up workspace holds no database ${block.database}`)
    return [databaseTag(database.id, database.dataSource, database.title)]
  }
  // A toggle's title follows its opening tag, and what lies in it follows a blank line.
  const inside = shown(block.pages).map((tag) => `\n\n${tag}`)
  return [`<toggle>\n${block.title}${inside.join("")}\n</toggle>`]
}

/** A page's content as Notion writes it at markdown_version=v2. */
function markdownOf(page: Page, moment: Moment): string {
  return page.content.flatMap((block) => blockText(block, moment)).join("\n\n")
}

/** The page of a list that a body asks for, built for each start and size as the connector builds its bodies; undefined for none. */
function listed(
  body: string,
  pages: readonly Page[],
  moment: Moment,
  bodyOf: (pageSize: number, startCursor: string | null) => Record<string, unknown>
): Record<string, unknown> | undefined {
  // Notion goes on from the result a cursor names: the cursor of a list's next page is its first result's id.
  const cursors = [null, ...pages.slice(1).map((page) => dashed(page.id))]
  for (const [from, startCursor] of cursors.entries()) {
    for (let size = 1; size <= PAGE_SIZE; size++) {
      if (JSON.stringify(bodyOf(size, startCursor)) !== body) continue
      const next = pages[from + size]
      const results = pages.slice(from, from + size).map((page) => pageObject(page, moment, false))
      return listReply(results, next === undefined ? null : dashed(next.id))
    }
  }
  return undefined
}

/** Pages by their last edit, the newest first. */
function newestFirst(pages: readonly Page[]): Page[] {
  return [...pages].sort((one, other) => Date.parse(other.edited.at) - Date.parse(one.edited.at))
}

/** Each of the eight reads as the workspace answers it at a moment; undefined for a request it holds no answer to. */
const ANSWERS: Readonly<Record<NotionRead, (id: string, asked: Asked, moment: Moment) => Reply | undefined>> = {
  me: () => {
    const owner = personOf(TOKEN_BOT.owner)
    const bot = {
      owner: { type: "user", user: personReply(owner.id, owner.name, owner.email) },
      workspace_id: dashed(WORKSPACE.id),
      workspace_limits: { max_file_upload_size_in_bytes: 5_368_709_120 },
      workspace_name: WORKSPACE.name
    }
    return reply(200, { object: "user", id: dashed(TOKEN_BOT.id), name: TOKEN_BOT.name, avatar_url: null, type: "bot", bot })
  },
  user: (id) => {
    const { name, email } = personOf(id)
    return reply(200, personReply(id, name, email))
  },
  search: (_id, { body }, moment) => {
    const live = newestFirst(PAGES.filter((page) => stateOf(page, moment) === "live"))
    const trashed = newestFirst(PAGES.filter((page) => stateOf(page, moment) === "trashed"))
    const answer =
      listed(body, live, moment, (pageSize, startCursor) => searchBody({ trash: false, pageSize, startCursor })) ??
      listed(body, trashed, moment, (pageSize, startCursor) => searchBody({ trash: true, pageSize, startCursor }))
    return answer === undefined ? undefined : reply(200, answer)
  },
  dataSource: (id) => {
    const database = databaseOf(id)
    const page = pageOf(database.page)
    // Each column with the settings of its type, which nothing reads, left empty.
    const columns = Object.entries({ Name: { id: "title", type: "title" }, ...COLUMNS })
    return reply(200, {
      object: "data_source",
      id: dashed(id),
      created_time: page.created.at,
      last_edited_time: page.edited.at,
      created_by: { object: "user", id: dashed(page.created.by) },
      last_edited_by: { object: "user", id: dashed(page.edited.by) },
      title: richText(database.title),
      description: [],
      icon: null,
      properties: Object.fromEntries(columns.map(([name, { id: column, type }]) => [name, { id: column, name, type, [type]: {} }])),
      parent: { type: "database_id", database_id: dashed(database.id) },
      database_parent: underPage(database.page),
      in_trash: false
    })
  },
  query: (id, { body }, moment) => {
    // The trash is no part of a query's results; an archived row is, when the query asks for every row.
    const rows = PAGES.filter(({ place }) => typeof place === "object" && "rowOf" in place && place.rowOf === id)
    const live = rows.filter((page) => stateOf(page, moment) === "live")
    const oldestFirst = [...live].sort((one, other) => Date.parse(one.created.at) - Date.parse(other.created.at))
    const answer =
      listed(body, oldestFirst, moment, (pageSize, startCursor) => rowsBody({ pageSize, startCursor, from: null })) ??
      listed(body, newestFirst(live), moment, (pageSize, startCursor) => editedRowsBody({ pageSize, startCursor }))
    return answer === undefined ? undefined : reply(200, answer)
  },
  page: (id, _asked, moment) => {
    const page = pageOf(id)
    return stateOf(page, moment) === "gone" ? notFound("page", id) : reply(200, pageObject(page, moment, true))
  },
  markdown: (id, { query }, moment) => {
    const page = pageOf(id)
    if (query !== "?markdown_version=v2") return undefined
    if (stateOf(page, moment) === "gone") return notFound("page", id)
    return reply(200, markdownReply(id, markdownOf(page, moment)))
  },
  block: (id) => {
    const toggle = toggleOf(id)
    if (toggle === undefined) return undefined
    const { page } = toggle
    return reply(200, {
      object: "block",
      id: dashed(id),
      parent: underPage(page.id),
      created_time: page.created.at,
      last_edited_time: page.edited.at,
      created_by: { object: "user", id: dashed(page.created.by) },
      last_edited_by: { object: "user", id: dashed(page.edited.by) },
      has_children: true,
      in_trash: false,
      type: "toggle",
      toggle: { rich_text: richText(toggle.title), color: "default" }
    })
  }
}

/** What the workspace answers a request with at a moment; it answers only the eight reads, and only of what it holds. */
function answered(method: string, url: string, body: string, moment: Moment): Reply {
  const { pathname, search } = new URL(url)
  const read = readOf(method, pathname)
  const answer = read === null ? undefined : ANSWERS[read](pathname.split("/")[3] ?? "", { query: search, body }, moment)
  if (answer === undefined) throw new Error(`the made-up workspace has no answer to ${method} ${pathname}${search}`)
  return answer
}

/** A request as the file holds one: a POST's body as the JSON it is. */
function requestOf(method: string, url: string, body: string): Exchange["request"] {
  return body === "" ? { method, url } : { method, url, json: z.json().parse(JSON.parse(body)) }
}

/**
 * An HTTP seam for one read, which answers each request from the workspace at `moment` and keeps it in `part`, once more for
 * each time this read asks it beyond what another read did. The double behind it still refuses a host no entry declares.
 */
function learning(http: Http, learnt: Learnt, part: Part, moment: Moment): Http {
  const asked = new Map<string, number>()
  return {
    async fetch(input, init) {
      const request = new Request(input, init)
      try {
        return await http.fetch(request.clone(), init)
      } catch (err) {
        if (!(err instanceof UnrecordedRequestError)) throw err
        const body = await request.text()
        const key = `${part} ${request.method} ${request.url} ${body}`
        const times = (asked.get(key) ?? 0) + 1
        asked.set(key, times)
        const response = answered(request.method, request.url, body, moment)
        if ((learnt.most.get(key) ?? 0) < times) {
          learnt.most.set(key, times)
          learnt.parts[part].push({ request: requestOf(request.method, request.url, body), response })
        }
        // Played as the double plays the file back: the body as `JSON.stringify` writes it.
        return new Response(JSON.stringify(response.json), { status: response.status, headers: response.headers })
      }
    },
    rateLimit: (host, resource) => http.rateLimit(host, resource),
    limited: (response) => http.limited(response),
    serverTime: () => http.serverTime()
  }
}

/** The account's connector, built by the registry on a platform of its own whose clock stands at `at`, asking the workspace at `moment`. */
function accountOn(learnt: Learnt, part: Part, moment: Moment, at: string): Connector {
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.notion, undefined)
  const { files, sockets, workers, clock, logger, http } = createTestPlatform({ clock: new FakeClock(Date.parse(at)), allowList })
  const secret = (): Promise<string> => Promise.resolve(TOKEN)
  return createConnector(CONNECTORS, SOURCE, {
    config: CONFIG,
    files,
    http: learning(http, learnt, part, moment),
    sockets,
    workers,
    clock,
    logger,
    secret
  })
}

/** Syncs the stream from `cursor` in a window that ends at `at`, where the clock stands, and gives the cursor its last batch left. */
async function synced(learnt: Learnt, at: string, cursor: Cursor | null): Promise<Cursor | null> {
  const connector = accountOn(learnt, "exchanges", "before", at)
  let left = cursor
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, cursor, { end: at }, NEVER)) left = batch.cursor
  }
  return left
}

/** Every page of the stream's listing from `cursor`, of the workspace as it stands once its removals were made. */
async function listing(learnt: Learnt, cursor: Cursor | null): Promise<IdPage[]> {
  const connector = accountOn(learnt, "listing", "after", AT)
  const pages: IdPage[] = []
  for (const stream of await connector.streams()) {
    for await (const page of connector.listIds?.(stream, cursor, NEVER) ?? []) pages.push(page)
  }
  return pages
}

/** A version as the file names one. */
function version(objectId: string, sourceVersion: string): Version {
  return { source: SOURCE, objectId, sourceVersion }
}

/**
 * What a sync stores of a page, written down from the workspace: each person its version names who has a name (its maker, its
 * last editor, whom it mentions and a row's owners), then the page, all under the page's last edit.
 */
function versionsOf(page: Page): Version[] {
  const named = new Set([page.created.by, page.edited.by, ...mentionsOf(page), ...(page.row?.owners ?? [])])
  const people = [...named].filter((id) => personOf(id).name !== null)
  return [...people.map((id) => version(`notion:user:${id}`, page.edited.at)), version(`page:${page.id}`, page.edited.at)]
}

/** A request for a page's Markdown, as the connector asks it. */
function markdownRequest(id: string): Exchange["request"] {
  return { method: "GET", url: `${API}/v1/pages/${id}/markdown?markdown_version=v2` }
}

/** A token Notion does not take, at the check's first request. */
function refused(): Exchange {
  return {
    note: `A token Notion does not take. The message is Notion's example as far as its comma: what follows is the made-up text ${SAID}.`,
    request: { method: "GET", url: `${API}/v1/users/me` },
    response: reply(401, errorReply(401, "unauthorized", `API token is invalid, says ${SAID}.`))
  }
}

/** A token that lacks Read content: Notion answers who it is and its search, and refuses the chosen page's Markdown. */
function underPermitted(): Exchange {
  return {
    note: `The chosen page's Markdown, refused to a token that lacks Read content. The message is Notion's example, then ${SAID}.`,
    request: markdownRequest(HANDBOOK),
    response: reply(403, errorReply(403, "restricted_resource", `API token does not have access to this resource, says ${SAID}.`))
  }
}

/** Notion's limit met in the middle of a first read, as its page on request limits gives it: a 429, its reason, and `retry-after`. */
function limited(): Exchange {
  const message = `You have been rate limited. Please try again later, says ${SAID}.`
  const reason = { rate_limit_reason: "public_api_request_rate_limit", retry_after: String(RETRY_AFTER) }
  return {
    note: `The limit, met by the roadmap's second row once the first batch is stored. The message is Notion's example, then ${SAID}.`,
    request: { method: "GET", url: `${API}/v1/pages/${SECOND_ROW}` },
    response: reply(429, errorReply(429, "rate_limited", message, reason), { "retry-after": String(RETRY_AFTER) })
  }
}

/** The incident notes' Markdown with a subpage whose link ends in no id: the page fails, and nothing lies under it to go unread. */
function wrongItem(): Exchange {
  const broken = '<page url="https://app.notion.com/p/Postmortem-template">\nPostmortem template\n</page>'
  return {
    note: "The incident notes' Markdown, with a subpage whose link ends in no id: one failure, and the last the read brings of the page.",
    request: markdownRequest(INCIDENTS),
    response: reply(200, markdownReply(INCIDENTS, `${markdownOf(pageOf(INCIDENTS), "before")}\n\n${broken}`))
  }
}

/** The roadmap's first page of rows as the workspace answers it, but that a text stands where its results belong. */
function wrongPage(): Exchange {
  const [dataSource = ""] = followedDataSources()
  const url = `${API}${queryPath(dataSource)}`
  const body = JSON.stringify(rowsBody({ pageSize: CONFIG.options.pageSize, startCursor: null, from: null }))
  const { json, ...rest } = answered("POST", url, body, "before")
  return {
    note: `The roadmap's first page of rows with the made-up text ${WRITTEN} where its results belong.`,
    request: requestOf("POST", url, body),
    response: { ...rest, json: { ...z.record(z.string(), z.json()).parse(json), results: `The ${WRITTEN} rows moved` } }
  }
}

/** The data sources of the databases that lie under the chosen page: the only ones whose rows are asked for. */
function followedDataSources(): string[] {
  return DATABASES.filter(({ page }) => underChosen(pageOf(page))).map(({ dataSource }) => dataSource)
}

/** The whole file, from what each part was answered and from the workspace. */
function fileOf({ parts }: Learnt): RecordedSourceFile {
  // Every page a sync stores: under the chosen page, and quiet for 90 seconds by the replies' date. Then the roadmap's first rows.
  const quiet = (page: Page): boolean => Date.parse(page.edited.at) + QUIET_MS <= Date.parse(REPLIED)
  const stored = PAGES.filter((page) => stateOf(page, "before") === "live" && underChosen(page) && quiet(page))
  const rows = stored.filter(({ place }) => typeof place === "object" && "rowOf" in place)
  const firstRows = [...rows]
    .sort((one, other) => Date.parse(one.created.at) - Date.parse(other.created.at))
    .slice(0, CONFIG.options.pageSize)
  const owner = personOf(TOKEN_BOT.owner)
  if (owner.name === null) throw new Error("the made-up token's owner has no name for the check to give")
  return {
    source: SOURCE,
    origin: { how: "written", ...REFERENCE },
    config: CONFIG,
    at: AT,
    during: DURING,
    exchanges: parts.exchanges,
    holds: stored.flatMap(versionsOf),
    credential: {
      identity: { ref: `notion:user:${owner.id}`, name: owner.name },
      // The pages at the top of the workspace: a personal access token's check offers no other.
      containers: newestFirst(PAGES.filter((page) => page.place === "workspace" && stateOf(page, "before") === "live")).map(({ id }) => id)
    },
    refused: { exchanges: [refused()] },
    underPermitted: { exchanges: [underPermitted()], missing: ["Read content"] },
    // Seconds from the limited reply's arrival, which is where the suite's clock stands: the file's `at`.
    rateLimited: { exchanges: [limited()], retryAt: new Date(Date.parse(AT) + RETRY_AFTER * 1000).toISOString() },
    wrongItem: {
      exchanges: [wrongItem()],
      failures: [{ source: SOURCE, kind: "document", objectId: `page:${INCIDENTS}` }],
      unstored: versionsOf(pageOf(INCIDENTS))
    },
    wrongPage: { exchanges: [wrongPage()], unstored: firstRows.flatMap(versionsOf) },
    planted: [WRITTEN, SAID],
    listing: { exchanges: parts.listing },
    fetched: {
      exchanges: parts.fetched,
      live: [version(`page:${RELEASE}`, pageOf(RELEASE).edited.at)],
      deleted: [{ source: SOURCE, objectId: `page:${RETIRED}` }],
      hidden: [{ source: SOURCE, objectId: `page:${VENDOR}` }]
    }
  }
}

/**
 * The file the shared suite runs on: each request its reads ask of the workspace, as many times as one read asks it, and the
 * sections staged for its checks. A POST is answered only where `bodies.ts` builds its body, so a changed body changes the file.
 */
export async function writtenFile(): Promise<RecordedSourceFile> {
  const learnt: Learnt = { parts: { exchanges: [], listing: [], fetched: [] }, most: new Map() }
  // A first read after everything happened, then the poll a minute later; one inside the last hours, then once it all happened.
  await synced(learnt, new Date(Date.parse(AT) + BETWEEN_SYNCS_MS).toISOString(), await synced(learnt, AT, null))
  await synced(learnt, AT, await synced(learnt, DURING, null))
  await accountOn(learnt, "exchanges", "before", AT).check(NEVER)
  // Asked by id as the suite asks: at the moment inside the recording, for what is still there, then what was removed.
  const asked = [RELEASE, RETIRED, VENDOR].map((id): ItemRef => ({ objectId: `page:${id}`, kind: "document" }))
  const byId = accountOn(learnt, "fetched", "after", DURING)
  for (const stream of await byId.streams()) await byId.fetch?.(stream, asked, NEVER)
  // A listing from its start, then from each page's cursor, as after a stop there.
  for (const { cursor } of await listing(learnt, null)) await listing(learnt, cursor)
  return fileOf(learnt)
}

/** Notion's connector on a recorded source, as the shared suite takes a connector: built by the registry, as a core builds it. */
export function subjectOn(recorded: LoadedRecordedSource): ConnectorSubject {
  const secret = (): Promise<string> => Promise.resolve(TOKEN)
  return {
    build: ({ files, http, sockets, workers, clock, logger }) =>
      createConnector(CONNECTORS, SOURCE, { config: recorded.config, files, http, sockets, workers, clock, logger, secret }),
    hosts: [...CONNECTORS.notion.hosts],
    // Handed over so that the suite allows the host as a core does: with no profile, Notion's limit would name no time.
    rateProfile: CONNECTORS.notion.rateProfile,
    // The two reads Notion takes as a POST: its search, and the query of each database that lies under the chosen page.
    reads: ["/v1/search", ...followedDataSources().map(queryPath)],
    recorded
  }
}

if (import.meta.main) {
  const written = await writtenFile()
  const text = `${JSON.stringify(written, null, 2)}\n`
  // What the shared suite says of the file before it is written: a file it fails on is not written.
  const ended = await outcomes(subjectOn(recordedSourceFileSchema.parse(JSON.parse(text))))
  const failed = Object.entries(ended).filter(([, outcome]) => outcome !== PASSED)
  if (failed.length > 0) {
    const said = failed.map(([name, outcome]) => `  ${name}: ${outcome}\n`).join("")
    process.stderr.write(
      `nothing is written: ${failed.length} of the shared suite's ${Object.keys(ended).length} checks fail on the file\n${said}`
    )
    process.exitCode = 1
  } else {
    const file = recordedSourcePath(SOURCE, "written")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
    const { exchanges = [], listing: listed, fetched } = written
    const staged = `${listed?.exchanges?.length ?? 0} in listing, ${fetched?.exchanges?.length ?? 0} in fetched`
    process.stdout.write(
      `wrote ${file}: ${Buffer.byteLength(text)} bytes, ${exchanges.length} in exchanges, ${staged}, one in each other section\n`
    )
  }
}
