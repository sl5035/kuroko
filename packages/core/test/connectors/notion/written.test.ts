import fs from "node:fs"
import { describe, expect, test } from "vitest"
import { z } from "zod"
import { PAYLOAD_SCHEMAS, type SourceEvent } from "../../../src/connectors/contract"
import { NOTION_READS, readOf } from "../../../src/connectors/notion/client"
import { plainText } from "../../../src/connectors/notion/markdown"
import { listSchema, markdownSchema, pageSchema, titleOf, type NotionPage } from "../../../src/connectors/notion/schemas"
import { allowSource, CONNECTORS } from "../../../src/connectors/registry"
import { createAllowList } from "../../../src/platform/http"
import { createTestPlatform, FakeClock, loadRecordedSource, recordedSourcePath, type RecordedExchange } from "../../../src/testing/index"
import { MAYA, NEVER, PRIYA, RELEASE, ROW, TOMAS } from "./support"
import { RETIRED, SAID, VENDOR, WRITTEN } from "./workspace"
import { subjectOn, writtenFile } from "./writeRecording"

// The shared suite compares the names of versions and never a payload: this file holds what the connector makes of the
// responses written from Notion's reference, and holds the file to the script that writes it from the made-up workspace.

/** Notion's responses as they are written from its reference: the file the shared suite runs on. */
const RECORDED = loadRecordedSource("notion", "written")
/** Every exchange of the file: the recording, and each section that stages responses. */
const ALL: RecordedExchange[] = [
  RECORDED.exchanges,
  RECORDED.refused?.exchanges,
  RECORDED.underPermitted?.exchanges,
  RECORDED.rateLimited?.exchanges,
  RECORDED.wrongItem?.exchanges,
  RECORDED.wrongPage?.exchanges,
  RECORDED.listing?.exchanges,
  RECORDED.fetched?.exchanges
].flatMap((exchanges) => exchanges ?? [])
/** What Notion says as it refuses a request. */
const messageSchema = z.object({ message: z.string() })

/** The release process as the first read stores it: made by Maya, last edited by Priya, its text the plain text of its Markdown. */
const RELEASE_DOCUMENT: SourceEvent = {
  source: "notion",
  objectId: `page:${RELEASE}`,
  kind: "document",
  op: "upsert",
  sourceVersion: "2026-10-10T08:45:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T08:45:00.000Z",
  actorRef: `notion:user:${PRIYA}`,
  visibility: "private",
  payload: {
    url: `https://app.notion.com/p/Release-process-${RELEASE}`,
    createdAt: "2026-10-10T08:05:00.000Z",
    authorName: "Maya Okafor",
    title: "Release process",
    text: [
      "Marlin-teapot builds leave the release branch every Tuesday at 10:00.",
      "Cut the branch from main, run the smoke tests against staging, then tag the build and post it in the release channel."
    ].join("\n\n"),
    containerId: null
  }
}

/** The roadmap's first row: its properties a line each in the order of their names, then its own text; no copy of the roadmap's title. */
const FIRST_ROW: SourceEvent = {
  source: "notion",
  objectId: `page:${ROW}`,
  kind: "document",
  op: "upsert",
  sourceVersion: "2026-10-10T08:50:00.000Z",
  via: "backfill",
  occurredAt: "2026-10-10T08:50:00.000Z",
  actorRef: `notion:user:${PRIYA}`,
  visibility: "private",
  payload: {
    url: `https://app.notion.com/p/Ship-the-importer-${ROW}`,
    createdAt: "2026-10-10T08:10:00.000Z",
    authorName: "Maya Okafor",
    title: "Ship the importer",
    text: [
      "Done: no",
      "Due date: 2026-11-02 to 2026-11-06",
      "ID: ENG-42",
      "Owner: Priya Raman, Tomás Okafor",
      "Status: In progress",
      "",
      "Import the old tracker's issues, comments and labels."
    ].join("\n"),
    containerId: null
  }
}

/** A person as a version of a page names them: under that version's name and time, with no time of their own. */
function person(id: string, displayName: string, email: string, version: string): SourceEvent {
  return {
    source: "notion",
    objectId: `notion:user:${id}`,
    kind: "person",
    op: "upsert",
    sourceVersion: version,
    via: "backfill",
    occurredAt: version,
    actorRef: null,
    visibility: "private",
    payload: { url: null, createdAt: null, displayName, handle: null, email, bot: false }
  }
}

/**
 * Every event of a first read of the file's stream in a window that ends at the file's own moment. The connector is built by
 * the registry from the file's configuration on the file's responses, as the shared suite builds it.
 */
async function readWhole(): Promise<SourceEvent[]> {
  const allowList = createAllowList()
  allowSource(allowList, CONNECTORS.notion, undefined)
  const platform = createTestPlatform({ clock: new FakeClock(Date.parse(RECORDED.at)), allowList, recordings: RECORDED.exchanges })
  const connector = subjectOn(RECORDED).build(platform)
  const events: SourceEvent[] = []
  for (const stream of await connector.streams()) {
    for await (const batch of connector.sync(stream, null, { end: RECORDED.at }, NEVER)) events.push(...batch.events)
  }
  return events
}

/** A reply's body as JSON, of a reply that answered. */
function answered({ response }: RecordedExchange): unknown {
  return response.status === 200 ? JSON.parse(response.body ?? "null") : null
}

/** Every page a reply of the file shows, asked for by its id or among a search's or a query's results, read as the connector reads one. */
function pagesShown(): NotionPage[] {
  return ALL.flatMap((exchange) => {
    const read = readOf(exchange.request.method, new URL(exchange.request.url).pathname)
    const page = read === "page" ? pageSchema.safeParse(answered(exchange)).data : undefined
    if (page !== undefined) return [page]
    // The page of results staged as one that does not fit is no list.
    const list = read === "search" || read === "query" ? listSchema.safeParse(answered(exchange)).data : undefined
    return (list?.results ?? []).map((result) => pageSchema.parse(result))
  })
}

/** The text the connector keeps of each page's Markdown the file holds, whomever it mentions left unnamed. */
function textsShown(): string[] {
  return ALL.filter(({ request }) => readOf(request.method, new URL(request.url).pathname) === "markdown").flatMap((exchange) => {
    const markdown = markdownSchema.safeParse(answered(exchange)).data?.markdown
    return markdown === undefined ? [] : [plainText(markdown, () => null)]
  })
}

describe("the responses written for the Notion connector", () => {
  test("are what the script writes from the made-up workspace: a changed request or workspace fails here until it runs again", async () => {
    const committed: unknown = JSON.parse(fs.readFileSync(recordedSourcePath("notion", "written"), "utf8"))
    const stale = "the committed file is not what its script writes now: it is written again whenever a request or the workspace changes"

    expect(committed, stale).toStrictEqual(JSON.parse(JSON.stringify(await writtenFile())))
  })

  test("answer only the eight reads Notion's client may send, and each of them", () => {
    const reads = ALL.map(({ request }) => readOf(request.method, new URL(request.url).pathname))

    expect(reads).not.toContain(null)
    expect([...new Set(reads)].sort()).toEqual(Object.keys(NOTION_READS).sort())
  })

  test("map the release process to its whole document, its text the plain text of its Markdown", async () => {
    const events = await readWhole()

    expect(events.filter(({ objectId }) => objectId === `page:${RELEASE}`)).toStrictEqual([RELEASE_DOCUMENT])
  })

  test("map a row of the roadmap to a document whose text opens with its properties, a line each", async () => {
    const events = await readWhole()

    expect(events.filter(({ objectId }) => objectId === `page:${ROW}`)).toStrictEqual([FIRST_ROW])
  })

  test("yield each person a version names before its page and under its name, and nobody whose name Notion gives as null", async () => {
    const events = await readWhole()
    const version = "2026-10-10T08:50:00.000Z"
    const vendor = events.filter(({ sourceVersion }) => sourceVersion === "2026-10-10T08:30:00.000Z")

    // Maya made the row and Priya last edited it; she owns it with Tomás, and is named once.
    expect(events.filter(({ sourceVersion }) => sourceVersion === version)).toStrictEqual([
      person(MAYA, "Maya Okafor", "maya.okafor@example.test", version),
      person(PRIYA, "Priya Raman", "priya.raman@example.test", version),
      person(TOMAS, "Tomás Okafor", "tomas.okafor@example.test", version),
      FIRST_ROW
    ])
    // The vendor contacts were made by someone who has no name: no event names them, nor does the page as its author.
    expect(vendor.map(({ objectId }) => objectId)).toEqual([`notion:user:${MAYA}`, `page:${VENDOR}`])
    expect(PAYLOAD_SCHEMAS.document.parse(vendor.at(-1)?.payload).authorName).toBeNull()
  })

  // The suite finds only what a file plants, and a log written in a hurry holds a name, a title or the first words of a text.
  test("plant a text in a title, in a name and at the beginning of a text, beside the middle of one", () => {
    const pages = pagesShown()
    // A log is searched for a planted text whatever its case, so one that opens a sentence has its capital.
    const titles = pages.filter(({ parent }) => parent.type !== "workspace").map((page) => titleOf(page).toLowerCase())
    // The pages at the top of the workspace are what the check offers, each under its title.
    const names = pages.filter(({ parent }) => parent.type === "workspace").map((page) => titleOf(page).toLowerCase())
    const texts = textsShown().map((text) => text.toLowerCase())

    expect(RECORDED.planted).toContain(WRITTEN)
    expect(titles.some((title) => title.includes(WRITTEN))).toBe(true)
    expect(names.some((name) => name.includes(WRITTEN))).toBe(true)
    expect(texts.some((text) => text.startsWith(WRITTEN))).toBe(true)
    expect(texts.some((text) => text.indexOf(WRITTEN) > 0 && !text.endsWith(WRITTEN))).toBe(true)
  })

  // What a source says as it turns a connector away is what a careless one logs first.
  test("plant a text in what Notion says as it refuses a token, finds one short of Read content and limits a read", () => {
    const { refused, underPermitted, rateLimited, planted } = RECORDED
    const replies = [refused, underPermitted, rateLimited].flatMap((staged) => staged?.exchanges ?? []).map(({ response }) => response)

    expect(planted).toContain(SAID)
    expect(replies.map(({ status }) => status)).toEqual([401, 403, 429])
    for (const { body } of replies) expect(messageSchema.parse(JSON.parse(body ?? "null")).message).toContain(SAID)
  })

  // The suite asks by id on a clock that stands at that moment: only for such an object does a reading timed by that clock fail.
  test("say of a page that changed after their moment inside the recording that it is gone by id", () => {
    const { during, holds, fetched } = RECORDED
    const gone = [...(fetched?.deleted ?? []), ...(fetched?.hidden ?? [])].map(({ objectId }) => objectId)
    // A version of this connector is named by its time, in the form the file's moments have: the two compare as texts.
    const changedLater = holds.filter(({ objectId, sourceVersion }) => gone.includes(objectId) && sourceVersion > during)

    expect(changedLater.map(({ objectId }) => objectId)).toEqual([`page:${RETIRED}`])
  })
})
